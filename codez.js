// CodeZ (codezsy.com) as a provider in magpie, configured in the CodeZ panel.
//
// CodeZ is a new-api relay at https://api.codezsy.com. One key reaches the
// models of its group: GET /v1/models lists them, each with the APIs CodeZ
// says it serves it on (supported_endpoint_types: "openai" is chat
// completions, "openai-response" the Responses API, "anthropic" Messages,
// "gemini" Google's generateContent).
//
// Which API a model is asked on: an OpenAI model (gpt-…, codex…, o1…) on
// Responses, which CodeZ serves natively (and turns a chat request for one
// into), though its list says only "openai" for them; a Claude model on
// Messages; a Gemini model CodeZ serves on Gemini's own API on that, at
// /v1beta (geminiURL), so the Gemini CLI's requests reach it as Gemini's
// rather than through chat completions; every other on chat completions.
// The other APIs a model is served on go in `also`, so a client's request
// on one of them is relayed as it was sent.
//
// Where a key's requests go is set in the CodeZ panel: one of CodeZ's
// addresses or one typed. The address is kept in the account's metadata;
// an account signed in before there was a choice has none and goes to BASE.
//
// The panel can select a target API for a key's compatible models.
// Declaring just that API asks Magpie to translate other client protocols.

import { AutoRoutes, jsonUploads, UploadStats } from "./transport.js"

export const ID = "codez"
export const AUTO = "auto"
export const BASE = "https://api.codezsy.com/v1"
export const SITE = "https://codezsy.com"
export const KEYS = "https://codezsy.com/console/token"

// All three addresses reach the same CodeZ. BASE stays where an account
// added before the panel offered a choice goes.
export const BASES = [
  {
    value: "https://api-cfmax.codezsy.com/v1",
    label: "api-cfmax.codezsy.com",
    hint: "Cloudflare 优选节点，线路稳定。经过 Cloudflare：100 秒内还没开始回应的请求会被断开（524），流式请求一开始就有回应，不受影响。",
  },
  {
    value: "https://codezsy.com/v1",
    label: "codezsy.com",
    hint: "主站域名，和网站、控制台同一个地址。经过 Cloudflare，同样有 100 秒的限制。",
  },
  {
    value: "https://api-s.codezsy.com/v1",
    label: "api-s.codezsy.com",
    hint: "多台服务器中转，不经过 Cloudflare，没有 100 秒的限制，适合不走流式的长请求。",
  },
]
const CUSTOM = "custom"

// normalBase is a typed address as requests take it: http(s), no query,
// no trailing slash, /v1 when it names only the host; null when it is no
// such address.
export function normalBase(s) {
  let u
  try {
    u = new URL(String(s ?? "").trim())
  } catch {
    return null
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.search || u.hash || u.username || u.password) return null
  const path = u.pathname.replace(/\/+$/, "")
  return u.origin + (path || "/v1")
}

// The host needs a stable URL even in automatic mode. Resolve the live
// gateway separately for each request; never persist it as the user's choice.
export function baseOf(auth) {
  const md = auth?.metadata
  if (md?.base === AUTO) return BASES[0].value
  const chosen = md?.base === CUSTOM ? md?.customBase : md?.base
  return (chosen && normalBase(chosen)) || BASE
}

export async function requestBase(auth, routes) {
  if (auth.metadata?.base !== AUTO) return baseOf(auth)
  await routes.ready()
  if (routes.at === null) throw Object.assign(new Error("自动选路已停止，请重新加载密钥。"), { code: 409 })
  if (routes.unavailable) throw Object.assign(new Error("三条内置线路均未通过网关探测，请检查网络或手动指定地址。"), { code: 503 })
  return routes.current
}

// A positive protocol probe only covers the address actually tested.
export function verifiedFor(auth, base) {
  const md = auth?.metadata
  return md?.base !== AUTO || md.verifiedBase === base ? md?.verifiedModel : undefined
}

// Prior versions forced Responses even for models without endpoint metadata.
// New choices apply only to models declaring the API or verified by a probe.
export const TYPE_API = { openai: "chat", "openai-response": "responses", anthropic: "messages", gemini: "gemini" }
export const APIS = Object.values(TYPE_API)
export const ONLY = ["gpt-responses", "responses", ...APIS.map((api) => "use-" + api)]

// onlyOf is the one an account was set to, "" for none.
export function onlyOf(auth) {
  const v = auth?.metadata?.only
  return ONLY.includes(v) ? v : ""
}

const CHAT = "@ai-sdk/openai-compatible"
const RESPONSES = "@ai-sdk/openai"
const MESSAGES = "@ai-sdk/anthropic"
// magpie sends a model on @ai-sdk/google through the plugin as Google's
// Gemini API asks it: <base>/models/<model>:streamGenerateContent
const GEMINI = "@ai-sdk/google"

// the AI SDK package of each API CodeZ names
export const SDK = { chat: CHAT, responses: RESPONSES, messages: MESSAGES, gemini: GEMINI }

export function canChat(id, types) {
  return !imageModel(types) && !/(?:^|[-_/])(embeddings?|rerank|whisper|tts|dall-e|gpt-image|imagen|sora|veo)(?:[-_.0-9]|$)/i.test(id)
}

export function declaredAPIs(id, types) {
  if (!canChat(id, types) || !Array.isArray(types)) return []
  return APIS.filter((api) => types.some((type) => TYPE_API[type] === api))
}

export function forcedAPI(id, types, only, verifiedModel) {
  if (imageModel(types)) return ""
  if (only === "responses" || (only === "gpt-responses" && openAIModel(id))) return "responses"
  if (!only?.startsWith("use-") || !canChat(id, types)) return ""
  const api = only.slice(4)
  return APIS.includes(api) && (id === verifiedModel || declaredAPIs(id, types).includes(api)) ? api : ""
}

// geminiURL is where CodeZ takes a request magpie sent under base for
// Google's Gemini API: new-api serves it at /v1beta beside /v1, and
// answers 404 under /v1. Any other URL is as it was.
export function geminiURL(url, base) {
  const u = String(url)
  if (!u.startsWith(base + "/models/") || !/:(streamGenerateContent|generateContent|countTokens)(\?|$)/.test(u)) return u
  return base.replace(/\/v1$/, "") + "/v1beta" + u.slice(base.length)
}

// withBearer is a request's init with the key in its Authorization.
export function withBearer(init, key) {
  const headers = new Headers(init?.headers)
  headers.set("authorization", `Bearer ${key}`)
  return { ...init, headers }
}

function last(id) {
  return id.slice(id.lastIndexOf("/") + 1).toLowerCase()
}

// openAIModel is magpie's (internal/provider/provider.go openAIModel).
export function openAIModel(id) {
  const m = last(id)
  return m.startsWith("gpt-") || m.startsWith("codex") || (m.length > 1 && m[0] === "o" && m[1] >= "0" && m[1] <= "9")
}

export function claudeModel(id) {
  return last(id).startsWith("claude")
}

export function geminiModel(id) {
  return last(id).startsWith("gemini")
}

// imageModel is whether CodeZ lists a model as drawing on its images API
// (new-api marks gpt-image, dall-e, flux, imagen… image-generation; a chat
// model that also draws isn't).
export function imageModel(types) {
  return Array.isArray(types) && types.includes("image-generation")
}

// apisOf is the API a model is asked on, then the others it is served on,
// subject to the account's selected protocol. An image model is on
// chat's package: magpie draws with a plugin's model only on that one, at
// the base's /images, which no key's Responses limit is about.
export function apisOf(id, types, only = "", verifiedModel) {
  if (imageModel(types)) return { npm: CHAT, also: [] }
  const forced = forcedAPI(id, types, only, verifiedModel)
  if (forced) return { npm: SDK[forced], also: [] }
  types = Array.isArray(types) ? types : []
  const own = openAIModel(id) ? RESPONSES : claudeModel(id) ? MESSAGES : geminiModel(id) && types.includes("gemini") ? GEMINI : CHAT
  const also = [CHAT]
  for (const t of types) {
    const npm = SDK[TYPE_API[t]]
    if (npm && !also.includes(npm)) also.push(npm)
  }
  return { npm: own, also: also.filter((x) => x !== own) }
}

// Older model lists have no explicit input capabilities.
export function readsImages(id) {
  return claudeModel(id) || openAIModel(id) || geminiModel(id)
}

// row is a model as OpenCode's provider list has it, the shape magpie's
// plugin host reads from a models hook. Its name is its id, as CodeZ's
// console shows it.
export function row(id, types, base = BASE, only = "", inputs, verifiedModel) {
  const { npm, also } = apisOf(id, types, only, verifiedModel)
  // an image model gives images alone (magpie draws with it, as Codex's
  // image tool asks, and never offers it to chat with); it edits the
  // images it is given
  const draws = imageModel(types)
  const declared = !draws && Array.isArray(inputs) && inputs.some((kind) => ["text", "image", "audio"].includes(kind))
  const input = declared
    ? { text: inputs.includes("text"), image: inputs.includes("image") }
    : { text: true, image: draws || readsImages(id) }
  if (declared && inputs.includes("audio")) input.audio = true
  return {
    id,
    name: id,
    api: { id, url: base, npm },
    status: "active",
    headers: {},
    options: {},
    limit: { context: 0, output: 0 },
    capabilities: {
      temperature: !draws,
      reasoning: !draws,
      attachment: input.image || input.audio === true,
      toolcall: !draws,
      input,
      output: draws ? { text: false, image: true } : { text: true },
    },
    variants: {},
    ...(also.length ? { also } : {}),
  }
}

// rowsOf is the model list of CodeZ's /v1/models answer, null when the
// answer is no list.
export function rowsOf(body, base = BASE, only = "", verifiedModel) {
  if (!Array.isArray(body?.data)) return null
  const out = {}
  for (const m of body.data) {
    if (typeof m?.id !== "string" || !m.id) return null
    const inputs = m.modalities?.input ?? m.input_modalities
    out[m.id] = row(m.id, m.supported_endpoint_types, base, only, inputs, verifiedModel)
  }
  return out
}

function listModels(fetchImpl, auth, base, signal) {
  return fetchImpl(`${base}/models`, {
    headers: { authorization: `Bearer ${auth.key}`, accept: "application/json" },
    signal: signal ?? AbortSignal.timeout(15000),
    redirect: "error",
  })
}

// familyOf is the family a model id is counted under on its account's
// row: GPT for OpenAI's (gpt-, codex, o1…), else the id's first word
// without the version after it.
const NAMES = { claude: "Claude", gemini: "Gemini", deepseek: "DeepSeek", glm: "GLM", kimi: "Kimi", qwen: "Qwen", grok: "Grok", minimax: "MiniMax" }
export function familyOf(id) {
  if (openAIModel(id)) return "GPT"
  const first = last(id).split(/[-_.:\s]/)[0] || last(id)
  const w = first.replace(/\d+$/, "") || first // qwen3.7-plus is Qwen's
  return NAMES[w] ?? w.charAt(0).toUpperCase() + w.slice(1)
}

// summary is an account's row: where its key's requests go, and the
// families its key lists, most first ("api-s.codezsy.com · Claude 12 ·
// GPT 11"), so keys of different groups tell apart at a glance.
export function summary(base, ids) {
  const n = new Map()
  for (const id of ids) n.set(familyOf(id), (n.get(familyOf(id)) ?? 0) + 1)
  const fams = [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const shown = fams.slice(0, 4).map(([f, c]) => `${f} ${c}`)
  if (fams.length > 4) shown.push(`+${fams.length - 4}`)
  return [new URL(base).host, ...(ids.length ? shown : ["no models"])].join(" · ")
}

const refused = (status) => `CodeZ 拒绝了这把密钥（HTTP ${status}），请在「CodeZ 面板」中编辑或更换密钥。`

// Magpie owns the provider editor. It always offers Add / Sign in again,
// even for a provider managed by a page. Never accept a second key there.
const panelOnly = "请打开 Magpie 侧栏的「插件 → CodeZ 面板」，在那里添加或更换密钥。"

export function createPlugin({ fetchImpl = globalThis.fetch, configured = () => false, memory, routes = new AutoRoutes(BASES, { fetchImpl }), uploads = new UploadStats() } = {}) {
  const upload = jsonUploads(fetchImpl, { stats: uploads })
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // ??= keeps a provider the user set up in plugins.json
      //
      // searches: CodeZ runs the web search tool of a Responses or Messages
      // request itself, so magpie sends Claude Code's WebSearch and Codex's
      // web_search on as they came. Unsaid, magpie takes the tool out of
      // the request, unless it has a searcher of its own to answer it with.
      cfg.provider[ID] ??= { name: "CodeZ", website: SITE, npm: CHAT, api: BASE, models: {}, searches: true }
    },

    auth: {
      // Magpie enumerates hooks again on client.auth.set. Don't advertise
      // an unconfigured provider (and therefore a second sign-in) on install.
      get provider() { return configured() ? ID : undefined },
      methods: [{
        type: "api",
        label: "CodeZ panel",
        labels: { zh: "CodeZ 面板" },
        // A select with no options traps the CLI in a “1 to 0” prompt.
        // Decline the unsupported flow before Magpie asks for any input.
        ask() { throw new Error(panelOnly) },
        // Never let a direct API-key call skip validation in the panel.
        authorize: async () => ({ type: "failed", error: panelOnly }),
      }],
      // magpie puts the key on each request in the header the model's own
      // API takes (x-goog-api-key for a Gemini model's), whichever API the
      // request is on; CodeZ's Responses API reads only Authorization. So
      // the fetch sends the key as a Bearer on each, which every API of
      // CodeZ's takes, and moves a Gemini request to /v1beta (geminiURL)
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const base = baseOf(auth)
        const builtIn = base === BASE || BASES.some((b) => b.value === base)
        const auto = auth.metadata?.base === AUTO
        return {
          baseURL: base,
          apiKey: auth.key,
          async fetch(input, init) {
            const source = input instanceof Request ? input : null
            const url = source ? source.url : String(input)
            const request = withBearer({ ...init, headers: init?.headers ?? source?.headers }, auth.key)
            const signal = request.signal ?? source?.signal
            signal?.throwIfAborted()
            if (memory && builtIn) await memory.enhance(base, url, request)
            const target = new URL(geminiURL(url, base))
            if (target.origin !== new URL(base).origin || target.username || target.password) {
              throw new Error("模型请求地址与这把密钥的地址不一致")
            }
            if (auto) {
              const chosen = await requestBase(auth, routes)
              target.host = new URL(chosen).host
              request.headers.delete("host")
            }
            signal?.throwIfAborted()
            request.redirect = "error"
            // A Request can own an unbuffered upload. Keep it streaming and
            // preserve its method and cancellation instead of reading it twice.
            if (source) return fetchImpl(new Request(target, source), request)
            return upload(target.href, request, builtIn && auth.metadata?.base !== CUSTOM)
          },
        }
      },
      // CodeZ hides a key's quota from its API (quota_details_hidden), so
      // this only checks the key and says where its balance is
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        let res, base
        try {
          base = await requestBase(auth, routes)
          res = await listModels(fetchImpl, auth, base)
        } catch (e) {
          return { error: `CodeZ unreachable: ${e?.cause?.code || e?.message || "network error"}`, windows: [] }
        }
        if (res.status === 401 || res.status === 403) return { error: refused(res.status), signIn: "expired", windows: [] }
        if (!res.ok) return { error: `CodeZ answered HTTP ${res.status}`, windows: [] }
        let body
        try {
          body = await res.json()
        } catch {
          body = null
        }
        const ids = Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter((x) => typeof x === "string" && x) : []
        // the name given the key in the panel, as magpie names the account
        const name = typeof auth.metadata?.name === "string" ? auth.metadata.name.trim() : ""
        return { plan: summary(base, ids), ...(name ? { user: name } : {}), windows: [] }
      },
    },

    provider: {
      id: ID,
      // each key's own models: a key belongs to one group
      async models(provider, { auth, signal } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        let res, base
        try {
          base = await requestBase(auth, routes)
          res = await listModels(fetchImpl, auth, base, signal)
        } catch {
          return provider.models // unreachable: the list it had stays
        }
        if (res.status === 401 || res.status === 403) throw Object.assign(new Error(refused(res.status)), { signIn: "expired" })
        if (!res.ok) return provider.models
        let body
        try {
          body = await res.json()
        } catch {
          throw new Error("CodeZ sent no model list")
        }
        const rows = rowsOf(body, baseOf(auth), onlyOf(auth), verifiedFor(auth, base))
        if (!rows) throw new Error("CodeZ sent no model list")
        return rows
      },
    },
  }
}
