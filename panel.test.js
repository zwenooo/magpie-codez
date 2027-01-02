import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { accountsIn, authWith, freshID, list, Panel, probe, tail, tryAPI } from "./panel.js"
import { AUTO, BASES, createPlugin } from "./codez.js"
import { AutoRoutes } from "./transport.js"

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const MODELS = {
  data: [
    { id: "gemini-4-neon", supported_endpoint_types: ["openai", "openai-response", "anthropic", "gemini"] },
    { id: "claude-opus-5-5", supported_endpoint_types: ["anthropic", "openai"] },
  ],
}

// a CodeZ that knows the keys in good, and a client that saves as magpie's
function world(auth, routes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codez-panel-"))
  const file = path.join(dir, "plugin-auth.json")
  fs.writeFileSync(file, JSON.stringify(auth))
  const seen = []
  const good = new Set(["sk-a1111", "sk-b2222", "sk-n3333"])
  const fetchImpl = async (url, init) => {
    const key = (init?.headers?.authorization ?? "").replace("Bearer ", "")
    seen.push({ url, key, body: init?.body })
    if (!good.has(key)) return json(401, { error: { message: "无效的令牌" } })
    if (url.endsWith("/models")) return json(200, MODELS)
    return json(200, { choices: [{ message: { content: "ok" } }] })
  }
  const client = {
    auth: {
      set: async ({ path: { id }, body }) => {
        const all = JSON.parse(fs.readFileSync(file, "utf8"))
        all[id] = body
        fs.writeFileSync(file, JSON.stringify(all))
        return { data: true }
      },
      remove: async ({ path: { id } }) => {
        const all = JSON.parse(fs.readFileSync(file, "utf8"))
        delete all[id]
        fs.writeFileSync(file, JSON.stringify(all))
        return { data: true }
      },
    },
  }
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"))
  return { panel: new Panel({ configDir: dir, client, fetchImpl, routes }), seen, read }
}

describe("the keys in plugin-auth.json", () => {
  test("CodeZ's own, the first one first; only a key's tail is shown", () => {
    const all = { "codez#b": { type: "api", key: "k2" }, other: { type: "api", key: "x" }, codez: { type: "api", key: "k1" }, "codez#a": { type: "oauth" } }
    expect(accountsIn(all).map((a) => a.id)).toEqual(["codez", "codez#b"])
    expect(tail("sk-abcdef1234")).toBe("…1234")
    expect(tail("ab")).toBe("…")
  })

  test("a new key goes under codez while that's free", () => {
    expect(freshID({})).toBe("codez")
    expect(freshID({ codez: {} }, () => "x1y2z3")).toBe("codez#x1y2z3")
  })

  test("a change keeps what else the key had", () => {
    const was = { type: "api", key: "sk-a1111", metadata: { base: "https://api-s.codezsy.com/v1", other: 1 } }
    expect(authWith(was, { name: " Claude 组 " }).auth).toEqual({ type: "api", key: "sk-a1111", metadata: { base: "https://api-s.codezsy.com/v1", other: 1, name: "Claude 组" } })
    expect(authWith(was, { base: "custom", customBase: "my.relay" }).error).toContain("http")
    expect(authWith(was, { base: "custom", customBase: "https://my.relay.dev" }).auth.metadata).toMatchObject({ base: "custom", customBase: "https://my.relay.dev/v1" })
    expect(authWith(was, { base: "https://evil.example/v1" }).error).toBe("没有这个地址")
    expect(authWith(was, { key: "sk a" }).error).toContain("空格")
    expect(authWith({ type: "api", key: "k", metadata: { name: "x" } }, { name: "" }).auth).toEqual({ type: "api", key: "k" })
    expect(authWith(null, {}).error).toBe("密钥不能为空")
  })
})

describe("asking CodeZ", () => {
  test("a key's models, with the API magpie asks each on", async () => {
    const r = await list(async () => json(200, MODELS), "https://api.codezsy.com/v1", "sk-a1111")
    expect(r.status).toBe(200)
    expect(r.models[0]).toMatchObject({ id: "gemini-4-neon", family: "Gemini", uses: "gemini" })
    expect(r.models[0].also).toEqual(["chat", "responses", "messages"])
    expect(r.models[1]).toMatchObject({ uses: "messages", also: ["chat"] })
    // an image model CodeZ lists is drawn with, at /images
    const drawn = await list(async () => json(200, { data: [{ id: "gpt-image-2", supported_endpoint_types: ["image-generation", "openai"] }] }), "https://api.codezsy.com/v1", "sk-a1111", "responses")
    expect(drawn.models[0]).toMatchObject({ id: "gpt-image-2", uses: "images", also: [] })
    const bad = await list(async () => json(401, { error: { message: "无效的令牌" } }), "https://x/v1", "k")
    expect(bad).toMatchObject({ status: 401, error: "无效的令牌" })
    const down = await list(async () => { throw Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } }) }, "https://x/v1", "k")
    expect(down).toMatchObject({ status: 0, error: "ECONNREFUSED" })
  })

  test("each API's smallest request, Gemini's at /v1beta", () => {
    const b = "https://api-s.codezsy.com/v1"
    expect(probe("chat", b, "k", "m").url).toBe(b + "/chat/completions")
    expect(probe("responses", b, "k", "m").body.max_output_tokens).toBe(16)
    expect(probe("messages", b, "k", "m").headers["x-api-key"]).toBe("k")
    expect(probe("gemini", b, "k", "gemini-4-neon").url).toBe("https://api-s.codezsy.com/v1beta/models/gemini-4-neon:generateContent")
  })

  test("a model asked on an API: its reply, or CodeZ's error", async () => {
    const ok = await tryAPI(async () => json(200, { content: [{ type: "text", text: "ok" }] }), "messages", "https://x/v1", "k", "claude")
    expect(ok).toMatchObject({ api: "messages", ok: true, status: 200, text: "ok" })
    const no = await tryAPI(async () => json(503, { error: { message: "当前分组上游负载已饱和" } }), "gemini", "https://x/v1", "k", "m")
    expect(no).toMatchObject({ ok: false, status: 503, error: "当前分组上游负载已饱和" })
  })
})

describe("protocol discovery", () => {
  const auth = { type: "api", key: "sk-a1111" }
  const names = (result) => result.choices.map((x) => x.value)

  test("only advertised chat APIs appear on a free check and a draft stays separate", async () => {
    const { panel, seen, read } = world({ codez: auth })
    await panel.check()
    expect(panel.status().accounts[0].protocols).toMatchObject({ total: 2, choices: [
      { value: "use-chat", count: 2 }, { value: "use-responses", count: 1 },
      { value: "use-messages", count: 2 }, { value: "use-gemini", count: 1 },
    ] })
    expect(seen).toHaveLength(1)
    panel.fetch = async (u, init) => {
      expect(u).toBe("https://new.example/v1/models")
      expect(init.headers.authorization).toBe("Bearer sk-b2222")
      return json(200, { data: [
        { id: "deepseek-v3", supported_endpoint_types: ["openai", "openai-alpha-search"] },
        { id: "gpt-image-2", supported_endpoint_types: ["image-generation", "gemini"] },
      ] })
    }
    const draft = await panel.protocols("codez", { key: "sk-b2222", base: "custom", customBase: "https://new.example" }, false)
    expect(names(draft)).toEqual(["use-chat"])
    expect(draft.total).toBe(1)
    expect(read().codez).toEqual(auth)
    expect(panel.status().accounts[0].protocols.choices).toHaveLength(4)
  })

  test("every forced API is reflected by the provider, and unsupported models keep their routes", async () => {
    const { panel, read } = world({ codez: auth })
    const provider = createPlugin({ fetchImpl: panel.fetch }).provider
    for (const [api, npm] of [["chat", "openai-compatible"], ["messages", "anthropic"], ["responses", "openai"], ["gemini", "google"]]) {
      await panel.save("codez", { only: "use-" + api })
      const rows = await provider.models({}, { auth: read().codez })
      expect(rows["gemini-4-neon"].api.npm).toBe("@ai-sdk/" + npm)
      expect(rows["gemini-4-neon"].also).toBeUndefined()
      expect(panel.status().accounts[0].check.models[0]).toMatchObject({ forced: api, uses: api, also: [] })
      if (api === "gemini" || api === "responses") {
        expect(rows["claude-opus-5-5"].api.npm).toBe("@ai-sdk/anthropic")
        expect(rows["claude-opus-5-5"].also).toEqual(["@ai-sdk/openai-compatible"])
      }
    }
    await panel.save("codez", { only: "" })
    expect(read().codez).toEqual(auth)
  })

  test("a real probe checks protocol shape, rejects stale choices and only enables the tested unlisted model", async () => {
    const { panel, read } = world({ codez: auth })
    const models = { data: [
      { id: "gpt-a", supported_endpoint_types: ["openai", "anthropic"] },
      { id: "gemini-b", supported_endpoint_types: ["openai"] },
    ] }
    const asked = []
    panel.fetch = async (url, init) => {
      if (url.endsWith("/models")) return json(200, models)
      asked.push(url)
      if (url.endsWith("/messages")) return json(200, { error: { message: "rejected" } })
      if (url.endsWith("/responses")) return json(200, { output: [{ type: "message" }] })
      if (url.endsWith(":generateContent")) return json(404, {})
      return json(200, { choices: [{ message: { content: "ok" } }] })
    }
    const result = await panel.protocols("codez", {}, true)
    expect(asked).toHaveLength(4)
    expect(asked.some((u) => u.endsWith("/v1beta/models/gemini-b:generateContent"))).toBe(true)
    expect(names(result)).toEqual(["use-chat", "use-responses"])
    expect(result.tested.filter((r) => r.ok).map((r) => r.api)).toEqual(["chat", "responses"])
    await expect(panel.save("codez", { only: "use-messages" })).rejects.toThrow("未检测到")
    await expect(panel.save("codez", { only: "use-responses", key: "sk-b2222" })).rejects.toThrow("未检测到")
    await expect(panel.save("codez", { only: "use-responses", base: "https://api-s.codezsy.com/v1" })).rejects.toThrow("未检测到")
    expect(read().codez).toEqual(auth)
    await panel.save("codez", { only: "use-responses" })
    expect(read().codez.metadata.verifiedModel).toBe("gpt-a")
    const rows = await createPlugin({ fetchImpl: panel.fetch }).provider.models({}, { auth: read().codez })
    expect(rows["gpt-a"].also).toBeUndefined()
    expect(rows["gemini-b"].api.npm).toBe("@ai-sdk/openai-compatible")
    await panel.save("codez", { only: "" })
    expect(read().codez).toEqual(auth)
  })

  test("mixed keys retain the distinct GPT restriction when another family supports Responses", async () => {
    const { panel } = world({ codez: auth })
    panel.fetch = async () => json(200, { data: [
      { id: "gpt-a", supported_endpoint_types: ["openai-response"] },
      { id: "claude-b", supported_endpoint_types: ["anthropic", "openai-response"] },
    ] })
    const { choices } = await panel.protocols("codez", {}, false)
    expect(choices).toEqual([
      { value: "use-responses", count: 2 },
      { value: "gpt-responses", count: 1 },
      { value: "use-messages", count: 1 },
    ])
    await panel.save("codez", { only: "gpt-responses" })
    expect(panel.status().accounts[0].check.models.map((m) => m.uses)).toEqual(["responses", "messages"])
  })

  test("no chat model means no billable requests or forced options", async () => {
    const { panel } = world({ codez: auth })
    const urls = []
    panel.fetch = async (url) => {
      urls.push(url)
      return json(200, { data: [
        { id: "gpt-image-2", supported_endpoint_types: ["image-generation", "openai"] },
        { id: "text-embedding-3", supported_endpoint_types: ["openai"] },
      ] })
    }
    expect(await panel.protocols("codez", {}, true)).toEqual({ choices: [], tested: [], total: 0 })
    expect(urls).toHaveLength(1)
  })
})

describe("the panel", () => {
  test("status shows each key's name, tail and address, never the key", async () => {
    const { panel } = world({ codez: { type: "api", key: "sk-a1111", metadata: { name: "Claude" } }, "codez#x": { type: "api", key: "sk-b2222", metadata: { base: "https://api-s.codezsy.com/v1" } } })
    await panel.check()
    const s = panel.status()
    expect(s.accounts.map((a) => [a.id, a.name, a.key, a.base, a.choice])).toEqual([
      ["codez", "Claude", "…1111", "https://api.codezsy.com/v1", ""],
      ["codez#x", "", "…2222", "https://api-s.codezsy.com/v1", "https://api-s.codezsy.com/v1"],
    ])
    expect(s.accounts[0].check.models.length).toBe(2)
    expect(JSON.stringify(s)).not.toContain('"sk-a1111"')
  })

  test("an HTTP 200 without a valid model list cannot register a first key", async () => {
    const { panel, read } = world({})
    for (const invalid of [{}, { data: [{ id: "" }] }, { data: [null] }]) {
      panel.fetch = async () => json(200, invalid)
      await expect(panel.add({ key: "sk-a1111" })).rejects.toThrow("模型列表格式错误")
      expect(read()).toEqual({})
      expect(panel.registered).toBe(false)
    }
  })

  test("bad data is reported separately from a refused key or unreachable server", async () => {
    const { panel } = world({ codez: { type: "api", key: "sk-a1111" } })
    panel.fetch = async () => json(200, {})
    await panel.check()
    expect(panel.status().accounts[0].check).toMatchObject({ invalidList: true, status: 0 })
  })

  test("a changed key is tried first; one CodeZ refuses isn't saved", async () => {
    const { panel, read } = world({ codez: { type: "api", key: "sk-a1111" } })
    await expect(panel.save("codez", { key: "sk-w4444" })).rejects.toThrow("拒绝")
    expect(read().codez.key).toBe("sk-a1111")
    await panel.save("codez", { key: "sk-n3333", name: "国模", base: "https://api-s.codezsy.com/v1" })
    expect(read().codez).toEqual({ type: "api", key: "sk-n3333", metadata: { base: "https://api-s.codezsy.com/v1", name: "国模" } })
  })

  test("a name alone is saved without asking CodeZ", async () => {
    const { panel, read, seen } = world({ codez: { type: "api", key: "sk-a1111" } })
    await panel.save("codez", { name: "主" })
    expect(seen).toEqual([])
    expect(read().codez.metadata).toEqual({ name: "主" })
  })

  test("a key kept to Responses, and let go again", async () => {
    const { panel, read, seen } = world({ codez: { type: "api", key: "sk-a1111", metadata: { name: "主" } } })
    await panel.check()
    expect(panel.status().accounts[0].check.models[1]).toMatchObject({ uses: "messages", also: ["chat"] })
    const asked = seen.length
    await panel.save("codez", { only: "responses" })
    expect(seen.length).toBe(asked) // the key and address are as they were
    expect(read().codez.metadata).toEqual({ name: "主", only: "responses" })
    // what was learned before the change is no longer shown
    expect(panel.status().accounts[0]).toMatchObject({ only: "responses", check: null })
    await panel.check()
    expect(panel.status().accounts[0].check.models.map((m) => [m.uses, m.also])).toEqual([["responses", []], ["responses", []]])
    await panel.save("codez", { name: "改名" })
    expect(read().codez.metadata).toEqual({ name: "改名", only: "responses" })
    await expect(panel.save("codez", { only: "chat" })).rejects.toThrow("没有这个接口选项")
    await panel.save("codez", { only: "" })
    expect(read().codez.metadata).toEqual({ name: "改名" })
  })

  test("upgrades keep a previously listed provider reachable without creating an account", () => {
    const { panel, read } = world({})
    const configDir = path.dirname(panel.file)
    const file = path.join(configDir, "plugin-providers.json")
    const original = JSON.stringify([{ id: "codez", signedIn: false }])
    fs.writeFileSync(file, original)
    const upgraded = new Panel({ configDir, client: panel.client })
    expect(upgraded.registered).toBe(true)
    expect(upgraded.accounts()).toEqual([])
    expect(read()).toEqual({})
    expect(fs.readFileSync(file, "utf8")).toBe(original)
  })

  test("the first key is validated before registration; one slot cannot be claimed twice", async () => {
    const { panel, read } = world({ other: { type: "api", key: "other" } })
    await expect(panel.add({ key: "invalid" })).rejects.toThrow("拒绝")
    expect(panel.accounts()).toHaveLength(0)
    expect(panel.registered).toBe(false)
    const first = panel.add({ key: "sk-a1111" })
    await expect(panel.add({ key: "sk-b2222" })).rejects.toMatchObject({ code: 409 })
    expect(await first).toEqual({ id: "codez" })
    expect(read().codez.key).toBe("sk-a1111")
    expect(panel.registered).toBe(true)
    await panel.remove("codez")
    expect(panel.registered).toBe(true)
    expect(panel.accounts()).toEqual([])
    expect(read()).toEqual({ other: { type: "api", key: "other" } })
  })

  test("add and remove", async () => {
    const { panel, read } = world({ codez: { type: "api", key: "sk-a1111" } })
    const { id } = await panel.add({ key: "sk-b2222", name: "Gemini" })
    expect(id).toMatch(/^codez#[a-z0-9]+$/)
    expect(read()[id]).toEqual({ type: "api", key: "sk-b2222", metadata: { base: "https://api-cfmax.codezsy.com/v1", name: "Gemini" } })
    await panel.remove(id)
    expect(Object.keys(read())).toEqual(["codez"])
    await expect(panel.remove("codez#gone")).rejects.toThrow("没有这把密钥")
  })

  test("speed asks every address with every key, twice", async () => {
    const { panel, seen } = world({ codez: { type: "api", key: "sk-a1111" } })
    const s = await panel.speed()
    expect(s.rows.map((r) => r.label).sort()).toEqual(["api-cfmax.codezsy.com", "api-s.codezsy.com", "api.codezsy.com", "codezsy.com"])
    expect(seen.length).toBe(8)
    expect(panel.status().speeds.rows.find((r) => r.current).base).toBe("https://api.codezsy.com/v1")
    // "current" is where the key goes now, not where it went when timed
    await panel.save("codez", { base: "https://api-s.codezsy.com/v1" })
    expect(panel.status().speeds.rows.find((r) => r.current).base).toBe("https://api-s.codezsy.com/v1")
  })

  test("only opted-in keys share automatic probes; current route, tests and fixed choices agree", async () => {
    const [a, b, c] = BASES.map((x) => x.value)
    const probes = []
    let offline = new Set([a])
    const routes = new AutoRoutes(BASES, { probe: async (url) => {
      probes.push(url)
      return offline.has(url) ? null : 80
    } })
    const { panel, read, seen } = world({
      codez: { type: "api", key: "sk-a1111", metadata: { base: a } },
      "codez#x": { type: "api", key: "sk-b2222", metadata: { base: c } },
    }, routes)
    try {
      expect(panel.status().auto).toBeNull()
      expect(probes).toEqual([])
      await panel.save("codez", { base: AUTO })
      expect(read().codez.metadata).toEqual({ base: AUTO })
      expect(seen[0].url).toBe(b + "/models")
      expect(panel.status().accounts[0]).toMatchObject({ choice: AUTO, base: b, check: { status: 200 } })
      expect(panel.status().accounts[1]).toMatchObject({ choice: c, base: c })
      await panel.save("codez#x", { base: AUTO })
      expect(probes.sort()).toEqual([a, b, c].sort())
      expect((await panel.test("codez", "mock", ["chat"])).base).toBe(b)
      await panel.save("codez#x", { base: c })
      offline = new Set([b, c])
      await routes.probe()
      await routes.probe()
      const s = panel.status()
      expect(s.auto).toMatchObject({ current: a, change: { from: b } })
      expect(s.accounts[0]).toMatchObject({ base: a, choice: AUTO, check: null })
      expect(s.accounts[1]).toMatchObject({ base: c, choice: c })
      expect(JSON.stringify(s.auto)).not.toContain("sk-")
      expect(read().codez.metadata).toEqual({ base: AUTO })
      await panel.check("codez")
      expect(seen.at(-1).url).toBe(a + "/models")
      offline = new Set([a, b, c])
      await routes.probe()
      await routes.probe()
      expect(panel.status().accounts[0].check.status).toBe(0)
      await expect(panel.test("codez", "mock", ["chat"])).rejects.toThrow("三条内置线路")
      await panel.save("codez", { base: a })
      expect(routes.timer).toBeNull()
      expect(panel.status().auto).toBeNull()
      expect(read().codez.metadata).toEqual({ base: a })
    } finally {
      routes.setEnabled(false)
    }
  })

  test("automatic drafts and unlisted protocol evidence stay bound to the measured gateway", async () => {
    const [a, b] = BASES.map((x) => x.value)
    let failed = false
    const routes = new AutoRoutes(BASES, { probe: async (url) => failed && url === a ? null : 80 })
    const { panel, read } = world({}, routes)
    const draft = { key: "sk-a1111", base: AUTO }
    panel.fetch = async (url) => {
      if (url.endsWith("/models")) return json(200, { data: [{ id: "qwen-mock", supported_endpoint_types: ["openai"] }] })
      return url.endsWith("/messages") ? json(200, { content: [] }) : json(404, {})
    }
    try {
      expect((await panel.protocols(undefined, draft, true)).base).toBe(a)
      expect(routes.timer).toBeUndefined()
      await panel.add({ ...draft, only: "use-messages" })
      expect(read().codez.metadata).toMatchObject({ base: AUTO, verifiedModel: "qwen-mock", verifiedBase: a })
      expect(panel.status().accounts[0].check.models[0].uses).toBe("messages")
      failed = true
      await routes.probe()
      await routes.probe()
      await panel.check("codez")
      const row = panel.status().accounts[0]
      expect(row.base).toBe(b)
      expect(row.protocols.tested).toEqual([])
      expect(row.check.models[0].uses).toBe("chat")
      await expect(panel.save("codez", { only: "use-messages" })).rejects.toThrow("未检测到")
      await panel.remove("codez")
      expect(routes.timer).toBeNull()
    } finally {
      routes.setEnabled(false)
    }
  })

  test("test asks the model on each API at the key's address", async () => {
    const { panel, seen } = world({ codez: { type: "api", key: "sk-a1111", metadata: { base: "https://api-s.codezsy.com/v1" } } })
    const r = await panel.test("codez", "gemini-4-neon", ["chat", "gemini"])
    expect(r.results.map((x) => [x.api, x.ok])).toEqual([["chat", true], ["gemini", true]])
    expect(seen.map((x) => x.url)).toEqual(["https://api-s.codezsy.com/v1/chat/completions", "https://api-s.codezsy.com/v1beta/models/gemini-4-neon:generateContent"])
  })
})
