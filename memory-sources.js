import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const slash = (dir) => dir.replaceAll("\\", "/")
const canonical = (dir) => process.platform === "win32" ? slash(dir).toLowerCase() : dir
const local = (dir) => path.isAbsolute(dir) && !/^[\\/]{2}/.test(dir)
const childOf = (dir, root) => canonical(dir) === canonical(root) || canonical(dir).startsWith(canonical(root) + "/")

async function read(file, limit = 256 * 1024) {
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size > limit) return ""
    return (await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return ""
    throw err
  }
}

async function list(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return []
    throw err
  }
}

// Match Magpie's project:dir: and project:host/owner/repo keys, including
// linked worktrees. Never run git or pass a remote URL into the prompt.
async function projectOf(cwd) {
  let root = cwd
  while (true) {
    const git = path.join(root, ".git")
    const stat = await fs.lstat(git).catch(() => null)
    if (stat) {
      let common = git
      if (stat.isFile()) {
        const target = (await read(git, 4096)).match(/^gitdir:\s*(.+)/)?.[1]
        if (!target || !local(path.resolve(root, target))) return { root }
        const worktree = path.resolve(root, target)
        const relative = (await read(path.join(worktree, "commondir"), 4096)).trim()
        common = path.resolve(worktree, relative)
      }
      if (stat.isSymbolicLink() || !local(common) || path.basename(common) !== ".git") return { root }
      const config = await read(path.join(common, "config"))
      const remotes = config.split(/^\s*(?=\[)/m).filter((s) => /^\[remote\s+"/i.test(s))
      const origin = remotes.find((s) => /^\[remote\s+"origin"\]/i.test(s)) ?? remotes[0]
      const url = origin?.match(/^\s*url\s*=\s*"?([^"\s]+)/im)?.[1] || ""
      const remote = url.match(/^(?:[a-z]+:\/\/(?:[^/]*@)?([^/:]+)(?::\d+)?\/|(?:[^/@]+@)?([^/:]{2,}):)([^?#]+)$/i)
      const key = remote && (remote[1] || remote[2]).toLowerCase() + "/" + remote[3].replace(/\/$/, "").replace(/\.git$/, "")
      return { root, key: key || "dir:" + slash(path.dirname(common)) }
    }
    const parent = path.dirname(root)
    if (parent === root) return { root: cwd, key: "dir:" + slash(cwd) }
    root = parent
  }
}

function frontMatter(text) {
  if (!text.startsWith("---\n")) return { meta: {}, body: text }
  const end = text.indexOf("\n---\n", 4)
  if (end === -1) return null
  try {
    const meta = Bun.YAML.parse(text.slice(4, end))
    return { meta: meta || {}, body: text.slice(end + 5).trim() }
  } catch {
    return null
  }
}

async function markdown(dir, accept, parse) {
  const files = (await list(dir)).filter((f) => f.isFile() && accept(f.name))
  const docs = []
  for (let i = 0; i < files.length; i += 24) {
    const batch = await Promise.all(files.slice(i, i + 24).map(async (f) => {
      const doc = frontMatter(await read(path.join(dir, f.name)))
      if (doc?.body) return parse(doc, f.name)
    }))
    docs.push(...batch.filter(Boolean))
  }
  return docs
}

function magpie(dir) {
  return markdown(dir, (name) => /^m_[\w-]+\.md$/.test(name), ({ meta, body }) => {
    if (meta.status && meta.status !== "active") return
    return {
      source: "Magpie", scope: meta.scope || "global", text: body,
      title: Array.isArray(meta.tags) ? meta.tags.join(" ") : "",
      priority: meta.pinned || meta.kind === "rule",
    }
  })
}

async function claude(home, env, dirs) {
  const bases = [path.join(home, ".claude"), path.join(home, ".rec-sessions"), env.CLAUDE_CONFIG_DIR].filter(Boolean)
  for (const accounts of [path.join(home, ".rec/claude/accounts"), path.join(home, ".forclaude/accounts")]) {
    for (const account of await list(accounts)) {
      if (account.isDirectory()) bases.push(path.join(accounts, account.name, "config"))
    }
  }
  const roots = new Set()
  for (const base of bases) {
    const projects = await fs.realpath(path.join(base, "projects")).catch(() => null)
    if (projects && local(projects)) roots.add(projects)
  }
  const docs = []
  for (const root of roots) {
    for (const dir of new Set(dirs)) {
      const folder = path.join(root, dir.replace(/[^a-zA-Z0-9]/g, "-"), "memory")
      const notes = await markdown(folder, (name) => name.endsWith(".md"), ({ body, meta }, name) => ({
        source: "Claude", text: body, title: String(meta.name || name), priority: meta.type === "feedback",
      }))
      docs.push(...notes)
    }
  }
  return docs
}

async function codex(dir, cwd) {
  const registry = await read(path.join(dir, "MEMORY.md"), 4 * 1024 * 1024)
  const docs = []
  for (const group of registry.split(/^# Task Group: /m)) {
    if (!group.trim()) continue
    const scope = group.match(/^applies_to:\s*cwd=([^;\n]+)/m)?.[1]
    if (/^applies_to:/m.test(group) && !scope) continue
    if (scope && !scope.split(/, | and | or /).some((root) => childOf(cwd, root.trim()))) continue
    const sections = group.split(/^## /m)
    for (const section of sections) {
      if (sections.length > 1 && !/^(Reusable knowledge|User preferences)\s*\n/.test(section)) continue
      docs.push({ source: "Codex", title: group.split("\n", 1)[0], text: section, priority: section.startsWith("User preferences") })
    }
  }
  const notes = await markdown(path.join(dir, "extensions/ad_hoc/notes"), (name) => name.endsWith(".md"), ({ body }, name) => ({ source: "Codex", title: name, text: body }))
  return docs.concat(notes)
}

const segmenter = new Intl.Segmenter("zh", { granularity: "word" })

// Use Chinese word boundaries; pair adjacent characters when the segmenter
// separates a name it doesn't know. Keep identifiers such as codez-next.
function terms(query) {
  const words = query.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+(?:[_.-][a-z0-9]+)*/gu) || []
  const result = new Set()
  for (const word of words) {
    if (/^[a-z0-9]/.test(word)) {
      if (word.length > 1 && !/^\d+$/.test(word)) result.add(word)
      continue
    }
    let previous = ""
    for (const { segment } of segmenter.segment(word)) {
      if (segment.length > 1) {
        result.add(segment)
        previous = ""
      } else {
        if (previous) result.add(previous + segment)
        previous = segment
      }
    }
  }
  const common = /^(你好|打开|开始|这个|那个|一下|什么|怎么|可以|帮我|我们|你们|需要|还是|一个|现在|之前|继续|the|and|for|with|to|is|of|in|it|you|my|this|that|please|how|do)$/
  return [...result].filter((s) => !common.test(s)).slice(-40)
}

const sensitive = /(?:\b(?:sk|ghp|github_pat|xox[baprs])[-_][\w-]{8,}|-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|:\/\/[^/\s]+:[^/\s]+@|(?:password|secret|token|api[_ -]?key|密码|密钥|口令)["']?\s*[:=：]\s*\S+|[\w+/=-]{48,})/i

function rank(docs, words, prompt) {
  const hits = []
  for (const doc of docs) {
    const title = doc.title.toLowerCase()
    for (const line of doc.text.split("\n")) {
      const text = line.replace(/^[-*]\s+/, "").replace(/\s*\[Task [\d, ]+\]$/, "").trim()
      if (text.length < 6 || text.length > 600 || text.startsWith("#") || sensitive.test(text)) continue
      const lower = text.toLowerCase()
      const matches = words.filter((term) => lower.includes(term) &&
        (term.length > 2 || !/^[a-z]/.test(term) || lower.split(/[^a-z0-9]+/).includes(term)))
      if (!matches.length || (words.length > 2 && matches.length === 1 && matches[0].length < 3)) continue
      if (prompt.includes(JSON.stringify(text).slice(1, -1))) continue
      let score = doc.priority ? 1 : 0
      for (const term of matches) score += Math.min(term.length, 8) + Number(title.includes(term))
      hits.push({ source: doc.source, text, score })
    }
  }
  hits.sort((a, b) => b.score - a.score)
  const seen = new Set()
  const results = []
  let remaining = 2800
  const minimum = (hits[0]?.score || 0) / 2
  for (const { source, text, score } of hits) {
    if (score < minimum) break
    const key = text.toLowerCase().replace(/\s+/g, "")
    const size = Buffer.byteLength(JSON.stringify({ source, text }))
    if (seen.has(key) || size > remaining) continue
    remaining -= size
    results.push({ source, text })
    seen.add(key)
    if (results.length === 8) break
  }
  return results
}

export class MemorySources {
  constructor(configDir, { home = os.homedir(), env = process.env } = {}) {
    this.configDir = configDir
    this.home = home
    this.env = env
    this.clear()
  }

  clear() {
    this.cache = new Map()
  }

  async load(cwd) {
    const { root, key } = await projectOf(cwd)
    const codexDir = path.join(this.env.CODEX_HOME || path.join(this.home, ".codex"), "memories")
    const scopes = new Set(["global", "agent:codex", "agent:codex-mcp-client"])
    if (key) scopes.add("project:" + key)
    const results = await Promise.allSettled([
      magpie(path.join(this.configDir, "memory")),
      claude(this.home, this.env, [this.home, root, cwd]),
      codex(codexDir, cwd),
    ])
    if (results.every((r) => r.status === "rejected")) throw new Error("Memory sources unavailable")
    const docs = results.flatMap((r) => r.status === "fulfilled" ? r.value : [])
    return docs.filter((doc) => doc.source !== "Magpie" || scopes.has(doc.scope))
  }

  async search(cwd, query, prompt) {
    const words = terms(query)
    if (!words.length || !local(cwd)) return []
    const cache = this.cache
    let entry = cache.get(cwd)
    if (!entry || Date.now() - entry.at > 30000) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value)
      entry = { at: Date.now(), data: this.load(cwd) }
      cache.set(cwd, entry)
    }
    const timer = new AbortController()
    try {
      // A slow filesystem must not hold the provider request indefinitely.
      const docs = await Promise.race([entry.data, delay(1000, null, { signal: timer.signal })])
      if (!docs) throw new Error("Memory search timed out")
      return rank(docs, words, prompt)
    } catch (err) {
      if (cache.get(cwd) === entry) cache.delete(cwd)
      throw err
    } finally {
      timer.abort()
    }
  }
}
