import { promisify } from "node:util"
import zlib from "node:zlib"

const MAX_INTERVAL = 66_000
const FRESH = 5 * MAX_INTERVAL
const COOLDOWN = 120_000
const TIMEOUT = 2_000

// Measure the gateway, not inference. A missing-key JSON rejection proves the
// models endpoint answered. A proxy error page or redirect does not.
export async function probeGateway(base, fetchImpl, parent) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(TIMEOUT)])
  const start = performance.now()
  const response = await fetchImpl(`${base}/models`, {
    method: "GET", headers: { accept: "application/json" }, credentials: "omit",
    cache: "no-store", redirect: "error", signal,
  })
  const ms = performance.now() - start
  if (response.status !== 200 && response.status !== 401) {
    await response.body?.cancel()
    return null
  }
  const body = await response.json()
  const message = body?.error?.message ?? (body?.success === false ? body.message : null)
  const valid = response.status === 401
    ? typeof message === "string" && !!message.trim()
    : Array.isArray(body?.data) && body.data.every((m) => typeof m?.id === "string" && m.id)
  return valid && !signal.aborted ? ms : null
}

function median(samples) {
  if (samples.length < 3) return null
  const ms = samples.map((x) => x.ms).sort((a, b) => a - b)
  return (ms[Math.floor((ms.length - 1) / 2)] + ms[Math.floor(ms.length / 2)]) / 2
}

// Only the three built-in gateways participate. Keys opt in independently;
// the measurements and timer are shared, and never receive any account data.
export class AutoRoutes {
  constructor(bases, { fetchImpl = globalThis.fetch, now = Date.now, probe = probeGateway } = {}) {
    this.bases = bases.map((b) => b.value)
    this.measure = (base, signal) => probe(base, fetchImpl, signal)
    this.now = now
    this.reset()
  }

  reset() {
    this.rows = this.bases.map((base) => ({ base, samples: [], failures: 0 }))
    this.current = this.bases[0]
    this.at = null
    this.change = null
    this.winner = null
    this.wins = 0
    this.unavailable = false
  }

  // The first account starts one loop. Never hold up provider registration
  // or keep a retiring plugin host alive. A draft only needs ready(), not a loop.
  setEnabled(enabled) {
    if (enabled === Boolean(this.timer)) return
    if (!enabled) {
      clearTimeout(this.timer)
      this.timer = null
      this.batch?.controller.abort()
      this.batch = null
      this.reset()
      return
    }
    const schedule = () => {
      this.timer = setTimeout(() => {
        schedule()
        void this.probe()
      }, 54_000 + Math.random() * 12_000)
      this.timer.unref?.()
    }
    schedule()
    void this.ready()
  }

  async ready() {
    const elapsed = this.now() - this.at
    if (this.at === null || elapsed < 0 || elapsed > 2 * MAX_INTERVAL) await this.probe()
  }

  probe() {
    if (this.batch) return this.batch.promise
    const controller = new AbortController()
    const batch = { controller }
    this.batch = batch
    batch.promise = this.round(controller.signal).finally(() => {
      if (this.batch === batch) this.batch = null
    })
    return batch.promise
  }

  async round(signal) {
    const samples = []
    const queue = this.bases.entries()
    const worker = async () => {
      for (const [i, base] of queue) {
        if (signal.aborted) return
        try {
          const ms = await this.measure(base, signal)
          samples[i] = Number.isFinite(ms) && ms >= 0 && ms <= TIMEOUT ? ms : null
        } catch {
          samples[i] = null
        }
      }
    }
    await Promise.all([worker(), worker()])
    if (signal.aborted) return
    const now = this.now()
    if (this.at !== null && (now < this.at || now - this.at > 2 * MAX_INTERVAL)) this.reset()
    const first = this.at === null
    this.at = now
    for (const [i, row] of this.rows.entries()) {
      row.samples = row.samples.filter((x) => now - x.at <= FRESH)
      if (samples[i] === null) row.failures++
      else {
        row.failures = 0
        row.samples.push({ at: now, ms: samples[i] })
        if (row.samples.length > 5) row.samples.shift()
      }
    }
    const active = this.rows.find((r) => r.base === this.current)
    const healthy = this.rows.filter((r) => !r.failures)
    // On cold start there is no working connection to preserve. Prefer the
    // first responding gateway in preset order, not the luckiest single RTT.
    if (first && active.failures && healthy.length) {
      this.current = healthy[0].base
      return
    }
    this.unavailable = !healthy.length && (first || active.failures >= 2)
    const best = healthy.filter((r) => r !== active && median(r.samples) !== null)
      .sort((a, b) => median(a.samples) - median(b.samples))[0]
    const ms = median(active.samples)
    const winner = !active.failures && ms !== null && best && ms - median(best.samples) >= Math.max(10, ms * 0.2) ? best : null
    this.wins = winner ? (this.winner === winner ? this.wins + 1 : 1) : 0
    this.winner = winner
    const failed = active.failures >= 2
    const faster = this.wins >= 3 && (!this.change || now - this.change.at >= COOLDOWN)
    const next = failed ? (best ?? healthy[0]) : faster ? winner : null
    if (next) {
      this.change = { from: this.current, at: now, reason: failed ? "连续探测失败" : "备用线路持续更快" }
      this.current = next.base
      this.winner = null
      this.wins = 0
    }
  }

  snapshot() {
    const rows = this.rows.map(({ base, failures, samples }) => ({ base, failures, ms: median(samples), count: samples.length }))
    return { current: this.current, at: this.at, change: this.change, unavailable: this.unavailable, rows }
  }
}

const MIN_BYTES = 32 * 1024
const MAX_BYTES = 50 * 1024 * 1024
// Worth it only when it saves a tenth of the upload.
const MAX_RATIO = 0.9
const MAX_ACTIVE = 4
const OFFER_TTL = 300_000
const zstd = typeof zlib.zstdCompress === "function" && promisify(zlib.zstdCompress)
const JSON_PATHS = new Set(["/v1/responses", "/v1/chat/completions", "/v1/messages"])

// Accept-Encoding in a *response* describes acceptable request codings for
// this resource (RFC 9110 §12.5.3). Neither '*' nor Content-Encoding suffices.
function acceptsZstd(value) {
  const matches = value.split(",").map((part) => part.trim()).filter((part) => /^zstd\b/i.test(part))
  if (matches.length !== 1) return false
  const match = /^zstd(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(matches[0])
  return !!match && (match[1] === undefined || Number(match[1]) > 0)
}

// UploadStats counts, since this process started, the request bodies sent to
// the model endpoints: their size before and after compression, and why the
// others went as they were. Sizes of bodies only, never what the network
// provider bills. Nothing of a request or its account is kept.
export class UploadStats {
  constructor() {
    this.total = { requests: 0, original: 0, sent: 0 }
    this.compressed = { requests: 0, original: 0, sent: 0, ms: 0 }
    this.skipped = {}
  }

  // A stream's size is not known before it is sent: it counts as a request
  // without adding to the bytes.
  plain(reason, size) {
    this.total.requests++
    this.total.original += size ?? 0
    this.total.sent += size ?? 0
    this.skipped[reason] = (this.skipped[reason] ?? 0) + 1
  }

  zipped(size, sent, ms) {
    for (const row of [this.total, this.compressed]) {
      row.requests++
      row.original += size
      row.sent += sent
    }
    this.compressed.ms += ms
  }

  snapshot() {
    if (!this.total.requests) return null
    return { total: { ...this.total }, compressed: { ...this.compressed }, skipped: { ...this.skipped } }
  }
}

function sizeOf(body) {
  if (typeof body === "string") return Buffer.byteLength(body, "utf8")
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) return body.byteLength
}

// Called for every address, but only built-ins may compress. Cache a positive
// signal for the exact gateway and endpoint, not the account or its payload.
// No trial POST and no replay: the coding is settled before the first byte.
export function jsonUploads(fetchImpl, { now = Date.now, stats = new UploadStats() } = {}) {
  const offers = new Map()
  let active = 0

  // encode compresses request in place, or returns why it stays as it is.
  async function encode(request, size, allowed, offered) {
    if (!allowed) return "custom"
    if (!zstd) return "runtime"
    if (size === undefined) return "stream"
    if (size < MIN_BYTES) return "small"
    if (size > MAX_BYTES) return "large"
    if (!offered) return "offer"
    // Waiting for a slot could cost more than the upload saves.
    if (active >= MAX_ACTIVE) return "busy"
    request.signal?.throwIfAborted()
    const start = performance.now()
    let bytes
    active++
    try {
      bytes = await zstd(request.body, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })
    } finally {
      active--
    }
    request.signal?.throwIfAborted()
    if (bytes.byteLength > size * MAX_RATIO) return "saving"
    request.body = bytes
    request.headers.set("content-encoding", "zstd")
    request.headers.delete("content-length")
    stats.zipped(size, bytes.byteLength, performance.now() - start)
  }

  return async (url, request, allowed = true) => {
    const { method, headers } = request
    const target = new URL(url)
    if (method?.toUpperCase() !== "POST" || !JSON_PATHS.has(target.pathname)) return fetchImpl(url, request)
    const size = sizeOf(request.body)
    if (target.search || headers.has("content-encoding") ||
      headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      stats.plain("format", size)
      return fetchImpl(url, request)
    }
    const endpoint = target.origin + target.pathname
    const skipped = await encode(request, size, allowed, offers.get(endpoint) > now())
    if (skipped) stats.plain(skipped, size)
    if (!allowed) return fetchImpl(url, request)
    let res
    try {
      res = await fetchImpl(url, request)
    } catch (err) {
      offers.delete(endpoint)
      throw err
    }
    if (res.ok && !res.redirected && acceptsZstd(res.headers.get("accept-encoding") ?? "")) {
      offers.set(endpoint, now() + OFFER_TTL)
    } else {
      offers.delete(endpoint)
    }
    return res
  }
}
