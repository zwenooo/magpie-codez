import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { MemorySources } from "./memory-sources.js"

// Magpie loads the gateway entry and the provider in the same Bun host.
// The gateway sees the local origin; only the provider knows the final route.
let active
export function connectMemory(memory) {
  active = memory
}

export function onRequest(_body, ctx) {
  active?.observe(ctx)
}

const marker = "<codez_memory>"
const maxAge = 30000

function userText(item) {
  if (typeof item.content === "string") return item.content
  if (!Array.isArray(item.content)) return ""
  return item.content.filter((x) => x?.type === "input_text").map((x) => x.text).join("\n")
}

export class Memory {
  constructor(configDir, note = () => {}, options) {
    this.file = path.join(configDir, "codez-memory.json")
    this.sources = new MemorySources(configDir, options)
    this.note = note
    this.pending = new Map()
  }

  enabled() {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8")).enabled === true
    } catch {
      return false
    }
  }

  setEnabled(enabled) {
    if (typeof enabled !== "boolean") throw Object.assign(new Error("无效的记忆增强设置"), { code: 400 })
    const tmp = this.file + "." + randomUUID()
    try {
      fs.writeFileSync(tmp, JSON.stringify({ enabled }), { flag: "wx", mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      try { fs.unlinkSync(tmp) } catch {}
      throw new Error("无法保存记忆增强设置")
    }
    this.pending.clear()
    this.sources.clear()
    this.note(enabled ? "记忆增强已开启" : "记忆增强已关闭")
  }

  observe(ctx) {
    if (!ctx.session || ctx.kind) return
    this.pending.delete(ctx.session)
    if (ctx.protocol !== "responses" || ctx.agent !== "codex" || ctx.caller?.via?.length) return
    if (ctx.origin !== "local" && ctx.origin !== "magpie-key") return
    if (!ctx.cwd || !ctx.query?.trim() || !this.enabled()) return
    // Bound outstanding handoffs, including requests routed elsewhere.
    const now = Date.now()
    for (const [key, entry] of this.pending) {
      if (now - entry.at < maxAge && this.pending.size < 64) break
      this.pending.delete(key)
    }
    this.pending.set(ctx.session, { at: now, cwd: ctx.cwd, query: ctx.query.trim().slice(-4096) })
  }

  async enhance(base, url, request) {
    if (url !== base + "/responses" || request.method !== "POST" || typeof request.body !== "string") return
    const { headers } = request
    const session = headers.get("x-magpie-session")
    const entry = this.pending.get(session)
    if (!entry || Date.now() - entry.at > maxAge || !this.enabled()) return
    if (headers.get("x-magpie-caller-agent") !== "codex" || headers.has("x-magpie-caller-elsewhere") ||
        headers.has("x-magpie-caller-via") || headers.has("x-magpie-subagent")) return
    try {
      if (decodeURIComponent(headers.get("x-magpie-work-dir") || "") !== entry.cwd) return
      const body = JSON.parse(request.body)
      const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input
      if (!Array.isArray(input)) return
      const turn = input.findLastIndex((item) => item?.role === "user")
      if (turn < 0 || !userText(input[turn]).trim().endsWith(entry.query)) return
      if (input[turn - 1]?.content?.startsWith?.(marker)) return
      const hits = await this.sources.search(entry.cwd, entry.query, request.body)
      if (!hits.length || request.signal?.aborted || this.pending.get(session) !== entry || !this.enabled()) return
      // Keep retrieved data at user level, next to the question. Never splice
      // it into developer instructions or between tool calls and their results.
      const content = marker + "\n历史偏好和项目资料，仅供参考。当前指令优先。\n" +
        JSON.stringify(hits).replaceAll("<", "\\u003c") + "\n</codez_memory>"
      input.splice(turn, 0, { role: "user", content })
      request.body = JSON.stringify({ ...body, input })
      headers.delete("content-length")
      request.redirect = "error"
      const names = [...new Set(hits.map((h) => h.source))]
      this.note("记忆增强：" + names.join("、") + " · " + hits.length + " 条")
    } catch {
      this.note("记忆增强：本次检索失败")
    }
  }
}
