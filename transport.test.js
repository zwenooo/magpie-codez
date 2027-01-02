import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { once } from "node:events"
import { promisify } from "node:util"
import zlib from "node:zlib"
import { AUTO, BASE, BASES, createPlugin, requestBase, verifiedFor } from "./codez.js"
import { AutoRoutes, jsonUploads, probeGateway, UploadStats } from "./transport.js"

const bases = BASES.map((b) => b.value)
const [first, second, third] = bases
const account = (base) => ({ type: "api", key: "synthetic", metadata: { base } })
const auto = account(AUTO)
const json = (status, data) => Response.json(data, { status })
const abort = () => new AbortController().signal

function network() {
  let time = 1000
  let latency = [80, 80, 80]
  const routes = new AutoRoutes(BASES, { now: () => time, probe: async (base) => latency[bases.indexOf(base)] })
  async function round(samples, step = 60_000) {
    time += step
    latency = samples
    await routes.probe()
    return routes.snapshot()
  }
  return { routes, round }
}

describe("automatic built-in gateway selection", () => {
  test("only anonymous JSON gateway answers count, never a redirect, HTML, rate limit or outage", async () => {
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push({ url, init })
      return json(401, { error: { message: "missing token" } })
    }
    expect(await probeGateway(first, fetchImpl, abort())).toBeGreaterThanOrEqual(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ url: first + "/models", init: { method: "GET", credentials: "omit", redirect: "error", cache: "no-store" } })
    expect(seen[0].init.headers).toEqual({ accept: "application/json" })
    expect(seen[0].init.body).toBeUndefined()
    expect(await probeGateway(first, async () => json(200, { data: [{ id: "mock" }] }), abort())).toBeGreaterThanOrEqual(0)
    const bad = [json(401, {}), json(200, {}), json(200, { data: [null] }), new Response("<html>"), ...[302, 429, 503].map((n) => json(n, {}))]
    for (const res of bad) {
      const routes = new AutoRoutes(BASES, { fetchImpl: async () => res.clone() })
      await routes.ready()
      expect(routes.snapshot().unavailable).toBe(true)
    }
  })

  test("one shared round, at most two concurrent, disabling cancels late results", async () => {
    const gate = Promise.withResolvers()
    let active = 0, peak = 0, calls = 0
    const routes = new AutoRoutes(BASES, { probe: async () => {
      calls++
      peak = Math.max(peak, ++active)
      await gate.promise
      active--
      return 10
    } })
    routes.setEnabled(true)
    routes.setEnabled(true)
    const pending = routes.probe()
    expect(pending).toBe(routes.probe())
    expect(calls).toBe(2)
    gate.resolve()
    await pending
    expect(peak).toBe(2)
    expect(calls).toBe(3)
    expect(routes.snapshot().rows.map((r) => r.count)).toEqual([1, 1, 1])
    const late = routes.probe()
    routes.setEnabled(false)
    await late
    expect(routes.snapshot().at).toBeNull()
    expect(routes.timer).toBeNull()
    expect(calls).toBe(5)
  })

  test("disabling automatic routing during startup cannot send a pending paid request to the default", async () => {
    const gate = Promise.withResolvers()
    const routes = new AutoRoutes(BASES, { probe: async () => gate.promise })
    const sent = []
    const p = createPlugin({ routes, fetchImpl: async (url) => { sent.push(url); return new Response() } })
    const loader = await p.auth.loader(async () => auto)
    routes.setEnabled(true)
    const pending = loader.fetch(first + "/responses", post())
    routes.setEnabled(false)
    gate.resolve(5)
    await expect(pending).rejects.toThrow("自动选路已停止")
    expect(sent).toHaveLength(0)
  })

  test("cold start chooses by priority; two consecutive failures change future requests, not a single failure", async () => {
    const { routes, round } = network()
    expect((await round([null, 90, 5])).current).toBe(second)
    expect((await round([50, null, 5])).current).toBe(second)
    expect((await round([50, 80, 5])).current).toBe(second)
    expect((await round([50, 2001, 5])).current).toBe(second)
    const changed = await round([50, null, 5])
    expect(changed).toMatchObject({ current: third, change: { from: second, reason: "连续探测失败" } })
    expect(changed.rows[1].failures).toBe(2)
    expect(await requestBase(account(second), routes)).toBe(second)
    expect(await requestBase(account(undefined), routes)).toBe(BASE)
    expect((await round([null, null, null])).unavailable).toBe(false)
    expect((await round([null, null, null])).unavailable).toBe(true)
    await expect(requestBase(auto, routes)).rejects.toThrow("三条内置线路")
    expect((await round([20, null, null])).current).toBe(first)
    expect(await requestBase(auto, routes)).toBe(first)
  })

  test("median needs three samples, 10 ms and 20% advantage, three wins and a cooldown", async () => {
    const { round } = network()
    for (let i = 0; i < 7; i++) expect((await round([40, 31, 70])).current).toBe(first)
    for (let i = 0; i < 7; i++) expect((await round([100, 81, 190])).current).toBe(first)
    const cold = await round([100, 50, 110], 350_000)
    expect(cold.rows[1]).toMatchObject({ ms: null, count: 1 })
    for (let i = 0; i < 3; i++) expect((await round([100, 50, 110])).current).toBe(first)
    const changed = await round([100, 50, 110])
    expect(changed).toMatchObject({ current: second, change: { from: first, reason: "备用线路持续更快" } })
    expect(changed.rows[1]).toMatchObject({ count: 5, ms: 50 })
    for (let i = 0; i < 6; i++) expect((await round([20, 90, 120], 10_000)).current).toBe(second)
    expect((await round([20, 90, 120], 60_000)).current).toBe(first)
  })

  test("an outage prevents sending; fixed and custom accounts do not depend on anonymous probes", async () => {
    const { routes, round } = network()
    await round([null, null, null])
    const sent = []
    const p = createPlugin({ routes, fetchImpl: async (url) => { sent.push(url); return new Response() } })
    const a = await p.auth.loader(async () => auto)
    await expect(a.fetch(first + "/responses", post())).rejects.toThrow("三条内置线路")
    const custom = { ...account("custom"), metadata: { base: "custom", customBase: "https://relay.invalid/sub/v1" } }
    for (const auth of [custom, account(second)]) {
      const loader = await p.auth.loader(async () => auth)
      await loader.fetch(loader.baseURL + "/responses", post())
    }
    expect(sent).toEqual(["https://relay.invalid/sub/v1/responses", second + "/responses"])
  })

  test("one loader follows new routes for inference, usage and models; no POST retry or changed live stream", async () => {
    const { routes, round } = network()
    await round([10, 40, 50])
    const seen = []
    const stream = new Response("data: first\n\n", { headers: { "content-type": "text/event-stream" } })
    const plugin = createPlugin({ routes, fetchImpl: async (url, init) => {
      seen.push([url, new Headers(init.headers).get("authorization"), init.redirect])
      if (url.endsWith("/models")) return json(200, { data: [{ id: "gpt-mock" }] })
      if (url.endsWith("/messages")) throw new Error("disconnected")
      return stream
    } })
    const loader = await plugin.auth.loader(async () => auto)
    const res = await loader.fetch(first + "/responses", post())
    await round([null, 40, 50])
    await round([null, 40, 50])
    expect(res).toBe(stream)
    expect(await res.text()).toBe("data: first\n\n")
    await loader.fetch(first + "/models/gemini-mock:streamGenerateContent?alt=sse", post())
    await expect(loader.fetch(first + "/messages", post())).rejects.toThrow("disconnected")
    const models = await plugin.provider.models({}, { auth: auto })
    expect(models["gpt-mock"].api.url).toBe(first)
    expect((await plugin.auth.usage(async () => auto)).plan).toContain(new URL(second).host)
    expect(seen.map(([url]) => url)).toEqual([first + "/responses", second + "beta/models/gemini-mock:streamGenerateContent?alt=sse", second + "/messages", second + "/models", second + "/models"])
    expect(seen.every(([, auth, redirect]) => auth === "Bearer synthetic" && redirect === "error")).toBe(true)
    await expect(loader.fetch("https://unrelated.invalid/v1/messages", post())).rejects.toThrow("地址不一致")
    expect(seen).toHaveLength(5)
    const verified = { metadata: { base: AUTO, verifiedBase: first, verifiedModel: "gpt-mock" } }
    expect(verifiedFor(verified, second)).toBeUndefined()
    expect(verifiedFor(verified, first)).toBe("gpt-mock")
  })

  test("a streamed Request preserves headers, body and query and is never buffered for compression", async () => {
    const { routes, round } = network()
    await round([null, 30, 10])
    const p = createPlugin({ routes, fetchImpl: async (url, init) => new Request(url, init) })
    const loader = await p.auth.loader(async () => auto)
    const original = new Request(first + "/responses?a=b", { method: "POST", body: "test", headers: { "x-example": "ok" } })
    const sent = await loader.fetch(original)
    expect(sent.url).toBe(second + "/responses?a=b")
    expect(sent.method).toBe("POST")
    expect(sent.headers.get("x-example")).toBe("ok")
    expect(sent.headers.get("authorization")).toBe("Bearer synthetic")
    expect(await sent.text()).toBe("test")
  })
})

const LARGE = JSON.stringify({ input: "长代码".repeat(5000), stream: true })
const unzip = promisify(zlib.zstdDecompress)
const post = (body = LARGE, headers = {}) => ({ method: "POST", body, headers: new Headers({ "content-type": "application/json; charset=utf-8", ...headers }) })
const offered = (value = "gzip, ZSTD;q=1") => new Response(null, { headers: { "accept-encoding": value } })

describe("negotiated zstd uploads", () => {
  test("only an explicit positive response offer enables that resource, and only for five minutes", async () => {
    let time = 0, reply
    const upload = jsonUploads(async () => reply, { now: () => time })
    const endpoint = first + "/responses"
    for (const value of ["*", "", "gzip", "zstd;q=0.000", "zstd;q=2", "zstd, zstd;q=0", "zstdx", "zstd;unsupported"]) {
      reply = offered(value)
      const plain = post()
      await upload(endpoint, plain)
      expect(plain.body).toBe(LARGE)
    }
    reply = offered("gzip, zstd;q=0.5")
    const initial = post()
    await upload(endpoint, initial)
    expect(initial.body).toBe(LARGE)
    for (const other of [second + "/responses", first + "/messages", endpoint + "?mode=x"]) {
      const plain = post()
      await upload(other, plain)
      expect(plain.body).toBe(LARGE)
    }
    const next = post()
    await upload(endpoint, next)
    expect(next.headers.get("content-encoding")).toBe("zstd")
    time += 300_000
    const expired = post()
    await upload(endpoint, expired)
    expect(expired.body).toBe(LARGE)
  })

  test("all three JSON protocols round trip exactly, after final memory edits, including UTF-8 below 32K characters", async () => {
    const sent = []
    const plugin = createPlugin({ fetchImpl: async (url, init) => { sent.push(init); return offered() }, memory: {
      async enhance(base, url, request) {
        if (url === base + "/responses") request.body = JSON.stringify({ input: [JSON.parse(request.body).input, "extra"] })
      },
    } })
    const loader = await plugin.auth.loader(async () => account(first))
    expect(LARGE.length).toBeLessThan(32 * 1024)
    for (const path of ["/responses", "/chat/completions", "/messages"]) {
      const input = post(LARGE, { "content-length": String(Buffer.byteLength(LARGE)) })
      await loader.fetch(first + path, input)
      await loader.fetch(first + path, input)
      const [plain, zipped] = sent.splice(0)
      expect(typeof plain.body).toBe("string")
      if (path === "/responses") expect(plain.body).toContain("extra")
      expect(zipped.headers.get("content-encoding")).toBe("zstd")
      expect(zipped.headers.has("content-length")).toBe(false)
      expect(zipped.body.byteLength).toBeLessThan(Buffer.byteLength(plain.body))
      expect(Buffer.compare(await unzip(zipped.body), Buffer.from(plain.body))).toBe(0)
      expect(input.headers.has("content-encoding")).toBe(false)
      expect(input.body).toBe(LARGE)
    }
  })

  test("32 KiB and 50 MiB inclusive, supports byte arrays, skips streams, other types, and existing encodings", async () => {
    const upload = jsonUploads(async () => offered())
    const endpoint = first + "/messages"
    await upload(endpoint, post("{}"))
    const max = 50 * 1024 * 1024
    for (const body of [new Uint8Array(32768), new ArrayBuffer(32768), new Uint8Array(max)]) {
      const req = post(body)
      await upload(endpoint, req)
      expect(req.headers.get("content-encoding")).toBe("zstd")
      expect(Buffer.compare(await unzip(req.body), new Uint8Array(body))).toBe(0)
    }
    for (const input of [post("x".repeat(32767)), post(new Uint8Array(max + 1)), post(new ReadableStream()),
      post(LARGE, { "content-type": "multipart/form-data" }), post(LARGE, { "content-encoding": "gzip" }),
      { ...post(), method: "PUT" }, { ...post(), headers: new Headers() }]) {
      const before = input.body
      await upload(endpoint, input)
      expect(input.body).toBe(before)
    }
    const random = post(crypto.getRandomValues(new Uint8Array(32768)))
    const bytes = random.body
    await upload(endpoint, random)
    expect(random.body).toBe(bytes)
    expect(random.headers.has("content-encoding")).toBe(false)
  })

  test("compresses only for a tenth saved, never queues for a slot, and counts bytes and reasons", async () => {
    const stats = new UploadStats()
    const plugin = createPlugin({ uploads: stats, fetchImpl: async () => offered() })
    const loader = await plugin.auth.loader(async () => account(first))
    const send = (request, path = "/messages") => loader.fetch(first + path, request)
    expect(stats.snapshot()).toBeNull()
    await loader.fetch(first + "/models")
    expect(stats.snapshot()).toBeNull()

    await send(post())
    const size = Buffer.byteLength(LARGE)
    expect(stats.snapshot()).toMatchObject({ total: { requests: 1, original: size, sent: size }, compressed: { requests: 0 }, skipped: { offer: 1 } })

    // Random base64 is a quarter smaller once compressed; with raw random
    // bytes around it less than a tenth is left to save.
    const random = (n) => Buffer.from(Array.from({ length: Math.ceil(n / 65536) }, () => crypto.getRandomValues(new Uint8Array(65536))).flatMap((x) => [...x]).slice(0, n))
    await send(post(Buffer.from(random(48 * 1024).toString("base64"))))
    await send(post(Buffer.concat([random(56 * 1024), Buffer.from(random(6 * 1024).toString("base64"))])))
    let s = stats.snapshot()
    expect(s.compressed.requests).toBe(1)
    expect(s.skipped).toEqual({ offer: 1, saving: 1 })

    await Promise.all(Array.from({ length: 6 }, () => send(post())))
    s = stats.snapshot()
    expect(s.compressed.requests).toBe(5)
    expect(s.skipped.busy).toBe(2)
    await send(post())
    await send(post("{}"))
    await send(post(new ReadableStream()))
    await send(post(LARGE, { "content-encoding": "gzip" }))
    await send(post(), "/messages?beta=true")
    const custom = await plugin.auth.loader(async () => ({ ...account("custom"), metadata: { base: "custom", customBase: first } }))
    await custom.fetch(first + "/messages", post())
    s = stats.snapshot()
    expect(s.compressed.requests).toBe(6)
    expect(s.skipped).toEqual({ offer: 1, saving: 1, busy: 2, small: 1, stream: 1, format: 2, custom: 1 })
    expect(s.total.requests).toBe(15)
    expect(s.total.original - s.total.sent).toBe(s.compressed.original - s.compressed.sent)
  })

  test("loopback server receives byte-identical JSON, valid lengths and a single request per SSE response", async () => {
    const received = []
    const server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      received.push({ encoding: req.headers["content-encoding"], length: req.headers["content-length"], body: Buffer.concat(chunks) })
      res.writeHead(200, { "accept-encoding": "zstd", "content-type": "text/event-stream" })
      res.write("data: hello\n\n")
      res.end("data: [DONE]\n\n")
    }).listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const local = `http://127.0.0.1:${server.address().port}`
      const p = createPlugin({ fetchImpl: (url, init) => fetch(local + new URL(url).pathname, init) })
      const loader = await p.auth.loader(async () => account(first))
      for (let i = 0; i < 2; i++) {
        const req = post(LARGE, { "content-length": String(Buffer.byteLength(LARGE)) })
        const response = await loader.fetch(first + "/messages", req)
        expect(await response.text()).toBe("data: hello\n\ndata: [DONE]\n\n")
      }
      expect(received).toHaveLength(2)
      const [plain, encoded] = received
      expect(plain.encoding).toBeUndefined()
      expect(encoded.encoding).toBe("zstd")
      expect(Number(encoded.length)).toBe(encoded.body.length)
      expect(encoded.body.length).toBeLessThan(plain.body.length)
      expect(Buffer.compare(plain.body, await unzip(encoded.body))).toBe(0)
    } finally {
      server.close()
    }
  })

  test("loss of an offer or a transport failure requires a new positive response", async () => {
    const encodings = []
    const upload = jsonUploads(async (url, init) => {
      encodings.push(init.headers.get("content-encoding"))
      if (encodings.length === 2) throw new Error("connection closed")
      if (encodings.length === 4) return new Response(null, { headers: { "content-encoding": "zstd" } })
      return offered()
    })
    const send = () => upload(first + "/messages", post())
    await send()
    await expect(send()).rejects.toThrow("connection closed")
    await send()
    await send()
    await send()
    expect(encodings).toEqual([null, "zstd", null, "zstd", null])
  })

  test("an explicit 415 clears permission without replay; custom URLs, even a typed preset, never learn it", async () => {
    const seen = []
    const p = createPlugin({ fetchImpl: async (url, init) => {
      seen.push(init.headers.get("content-encoding"))
      return seen.length === 2 ? new Response(null, { status: 415 }) : offered()
    } })
    const loader = await p.auth.loader(async () => account(first))
    await loader.fetch(first + "/responses", post())
    expect((await loader.fetch(first + "/responses", post())).status).toBe(415)
    expect(seen).toEqual([null, "zstd"])
    await loader.fetch(first + "/responses", post())
    for (const customBase of [first, "https://relay.invalid/v1"]) {
      const custom = await p.auth.loader(async () => ({ ...account("custom"), metadata: { base: "custom", customBase } }))
      await custom.fetch(customBase + "/responses", post())
      await custom.fetch(customBase + "/responses", post())
    }
    expect(seen).toEqual([null, "zstd", null, null, null, null, null])
    const signal = AbortSignal.abort(new Error("cancelled"))
    await expect(loader.fetch(first + "/responses", { ...post(), signal })).rejects.toThrow("cancelled")
    expect(seen).toHaveLength(7)
  })
})
