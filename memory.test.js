import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { BASE, createPlugin } from "./codez.js"
import { connectMemory, Memory, onRequest } from "./memory.js"

const folders = []
afterEach(() => {
  connectMemory(null)
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codez-memory-test-"))
  folders.push(home)
  const cwd = path.join(home, "repo")
  const config = path.join(home, ".config", "magpie")
  const project = cwd.replace(/[^a-zA-Z0-9]/g, "-")
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, data)
  }
  write(path.join(cwd, ".git/config"), '[core]\n  bare = false\n[remote "origin"]\n  url = git@github.com:sample/demo.git\n')
  const note = (id, scope, status, text) => write(path.join(config, "memory/m_" + id + ".md"),
    "---\nkind: rule\nscope: " + scope + "\nstatus: " + status + "\nsources:\n  - quote: 橙子原始引用\n---\n\n" + text)
  note(1, "project:github.com/sample/demo", "active", "橙子项目默认选择纸箱")
  note(2, "project:github.com/sample/other", "active", "橙子隔壁项目规则")
  note(3, "global", "superseded", "橙子过时规则")
  note(4, "agent:other", "active", "橙子其他客户端规则")
  note(5, "global", "active", "橙子密钥：fake-credential")
  write(path.join(home, ".codex/memories/MEMORY.md"), "# Task Group: Fruit\napplies_to: cwd=" + cwd + "; reuse_rule=scoped\n## Reusable knowledge\n- 橙子包装每箱十二个\n# Task Group: Other\napplies_to: cwd=" + cwd + "2; rule=x\n## Reusable knowledge\n- 橙子另一个项目\n")
  const topic = "---\nname: fruit\n---\n橙子需要贴产地标签"
  write(path.join(home, ".rec-sessions/projects", project, "memory/fruit.md"), topic)
  write(path.join(home, ".forclaude/accounts/demo/config/projects", project, "memory/fruit.md"), topic)
  const log = []
  const memory = new Memory(config, (msg) => log.push(msg), { home, env: {} })
  connectMemory(memory)
  const ctx = { cwd, agent: "codex", session: "one", protocol: "responses", origin: "magpie-key", query: "怎么包装橙子" }
  const body = { model: "test", stream: true, tools: [{ type: "function", name: "inspect" }], input: [
    { role: "developer", content: "instructions" },
    { role: "user", content: [{ type: "input_text", text: ctx.query }] },
    { type: "function_call", call_id: "a" }, { type: "function_call_output", call_id: "a", output: "output" },
  ] }
  const plugin = createPlugin({ memory, fetchImpl: async (_, init) => JSON.parse(init.body) })
  async function send({ input = body, headers = {}, base = BASE, route = "/responses" } = {}) {
    const opts = await plugin.auth.loader(async () => ({ type: "api", key: "mock", metadata: { base: "custom", customBase: base } }))
    return opts.fetch(base + route, { method: "POST", headers: {
      "x-magpie-work-dir": encodeURIComponent(cwd), "x-magpie-caller-agent": "codex", "x-magpie-session": ctx.session, ...headers,
    }, body: JSON.stringify(input) })
  }
  return { config, home, ctx, body, log, memory, send, write }
}

test("the panel preference persists and takes effect on the next request", async () => {
  const { ctx, memory, body, config, send, log } = fixture()
  expect(memory.enabled()).toBe(false)
  onRequest(body, ctx)
  expect(await send()).toEqual(body)
  memory.setEnabled(true)
  expect(new Memory(config).enabled()).toBe(true)
  expect(onRequest(body, ctx)).toBeUndefined()
  const out = await send()
  const [extra] = out.input.splice(1, 1)
  expect(out).toEqual(body)
  expect(extra.role).toBe("user")
  const hits = JSON.parse(extra.content.split("\n")[2])
  expect(hits.map((h) => h.source).sort()).toEqual(["Claude", "Codex", "Magpie"])
  expect(hits.map((h) => h.text).sort()).toEqual(["橙子项目默认选择纸箱", "橙子包装每箱十二个", "橙子需要贴产地标签"].sort())
  expect(log.join(" ")).not.toContain("橙子")
  memory.setEnabled(false)
  expect(new Memory(config).enabled()).toBe(false)
  expect(await send()).toEqual(body)
  expect(() => memory.setEnabled("true")).toThrow()
})

test("reject unknown provenance, other routes and mismatched session, project or user input", async () => {
  const { ctx, memory, body, send } = fixture()
  memory.setEnabled(true)
  for (const change of [{ origin: undefined }, { origin: "gateway-key" }, { origin: "remote" }, { agent: "claude" }, { kind: "subagent" }, { query: "other" }, { cwd: "" }]) {
    onRequest(body, { ...ctx, ...change })
    expect(await send()).toEqual(body)
  }
  onRequest(body, ctx)
  for (const headers of [{ "x-magpie-session": "two" }, { "x-magpie-work-dir": "another" }, { "x-magpie-caller-elsewhere": "1" }, { "x-magpie-caller-via": "another" }]) {
    expect(await send({ headers })).toEqual(body)
  }
  expect(await send({ base: "https://custom.example/v1" })).toEqual(body)
  expect(await send({ route: "/images/generations" })).toEqual(body)
  const delta = { input: [body.input.at(-1)] }
  expect(await send({ input: delta })).toEqual(delta)
  const enhanced = await send()
  expect(await send({ input: enhanced })).toEqual(enhanced)
})

test("a concurrent switch off discards in-flight lookup results", async () => {
  const { ctx, memory, body, send } = fixture()
  memory.setEnabled(true)
  onRequest(body, ctx)
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  memory.sources.search = () => { started.resolve(); return result.promise }
  const request = send()
  await started.promise
  memory.setEnabled(false)
  result.resolve([{ source: "Codex", text: "discard" }])
  expect(await request).toEqual(body)
})

test("ordinary requests and memory already in the prompt add no context", async () => {
  const { ctx, memory, body, send } = fixture()
  memory.setEnabled(true)
  for (const query of ["你好，打开一下这个", "continue please", "葡萄"]) {
    onRequest(body, { ...ctx, query })
    const input = { input: query }
    expect(await send({ input })).toEqual(input)
  }
  const known = "橙子项目默认选择纸箱\n橙子包装每箱十二个\n橙子需要贴产地标签"
  onRequest(body, ctx)
  const input = { ...body, instructions: known }
  expect(await send({ input })).toEqual(input)
})
