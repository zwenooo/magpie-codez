// CodeZ (codezsy.com) as a provider in magpie, signed in with an API key.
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
// Where a key's requests go is asked at sign-in: one of CodeZ's addresses
// (all reach the same CodeZ, so a key works on each), or one typed. The
// answer is kept in the account's metadata; an account signed in before
// there was a choice has none and goes to BASE.
//
// Which APIs a key's models are said to be served on can be narrowed to
// Responses, set in the panel and kept in the account's metadata too
// (onlyOf): magpie then translates a chat request for one to Responses
// instead of relaying it as it was sent.

export const ID = "codez"
export const BASE = "https://api.codezsy.com/v1"
export const SITE = "https://codezsy.com"
export const KEYS = "https://codezsy.com/console/token"

// CodeZ's addresses offered at sign-in, all in front of the same CodeZ (a
// key works on each). The hint is shown beside the choice on the command
// line and when the pointer rests on it in the window. BASE stays where an
// account signed in before there was a choice goes.
export const BASES = [
  {
    value: "https://api-cfmax.codezsy.com/v1",
    label: "api-cfmax.codezsy.com",
    hint: "Cloudflare's best-picked nodes, a steady route. Through Cloudflare: a request whose answer hasn't started within 100 s is cut (524); streamed ones start at once.",
    hintZh: "Cloudflare 优选节点，线路稳定。经过 Cloudflare：100 秒内还没开始回应的请求会被断开（524），流式请求一开始就有回应，不受影响。",
  },
  {
    value: "https://codezsy.com/v1",
    label: "codezsy.com",
    hint: "The main site's own address, the one its console is on. Through Cloudflare, with the same 100 s limit.",
    hintZh: "主站域名，和网站、控制台同一个地址。经过 Cloudflare，同样有 100 秒的限制。",
  },
  {
    value: "https://api-s.codezsy.com/v1",
    label: "api-s.codezsy.com",
    hint: "Relays on several servers, not through Cloudflare: no 100 s limit, for long requests that don't stream.",
    hintZh: "多台服务器中转，不经过 Cloudflare，没有 100 秒的限制，适合不走流式的长请求。",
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

// baseOf is where an account's requests go: what it chose at sign-in,
// else BASE.
export function baseOf(auth) {
  const md = auth?.metadata
  const chosen = md?.base === CUSTOM ? md?.customBase : md?.base
  return (chosen && normalBase(chosen)) || BASE
}

// ONLY are the ways a key's models can be kept to the Responses API: its
// GPT, Codex and o-series models alone, or every model it lists.
export const ONLY = ["gpt-responses", "responses"]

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
const BY_TYPE = { openai: CHAT, "openai-response": RESPONSES, anthropic: MESSAGES, gemini: GEMINI }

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

// apisOf is the API a model is asked on, then the others it is served on,
// by a key kept to Responses as only says (ONLY).
export function apisOf(id, types, only = "") {
  if (only === "responses" || (only === "gpt-responses" && openAIModel(id))) return { npm: RESPONSES, also: [] }
  types = Array.isArray(types) ? types : []
  const own = openAIModel(id) ? RESPONSES : claudeModel(id) ? MESSAGES : geminiModel(id) && types.includes("gemini") ? GEMINI : CHAT
  const also = [CHAT]
  for (const t of types) {
    const npm = BY_TYPE[t]
    if (npm && !also.includes(npm)) also.push(npm)
  }
  return { npm: own, also: also.filter((x) => x !== own) }
}

// Image input for the families known to read images; any other model is
// sent text only, so it is never sent what it can't read.
export function readsImages(id) {
  return claudeModel(id) || openAIModel(id) || geminiModel(id)
}

// row is a model as OpenCode's provider list has it, the shape magpie's
// plugin host reads from a models hook. Its name is its id, as CodeZ's
// console shows it.
export function row(id, types, base = BASE, only = "") {
  const { npm, also } = apisOf(id, types, only)
  const image = readsImages(id)
  return {
    id,
    name: id,
    api: { id, url: base, npm },
    status: "active",
    headers: {},
    options: {},
    limit: { context: 0, output: 0 },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: image,
      toolcall: true,
      input: { text: true, image },
      output: { text: true },
    },
    variants: {},
    ...(also.length ? { also } : {}),
  }
}

// rowsOf is the model list of CodeZ's /v1/models answer, null when the
// answer is no list.
export function rowsOf(body, base = BASE, only = "") {
  if (!Array.isArray(body?.data)) return null
  const out = {}
  for (const m of body.data) {
    if (typeof m?.id !== "string" || !m.id) return null
    out[m.id] = row(m.id, m.supported_endpoint_types, base, only)
  }
  return out
}

function listModels(fetchImpl, auth, signal) {
  return fetchImpl(`${baseOf(auth)}/models`, {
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

const refused = (status) => `CodeZ refused this key (HTTP ${status}): check it at ${KEYS}, then sign in again`

export function createPlugin({ fetchImpl = globalThis.fetch } = {}) {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      // ??= keeps a provider the user set up in plugins.json
      cfg.provider[ID] ??= { name: "CodeZ", npm: CHAT, api: BASE, models: {} }
    },

    auth: {
      provider: ID,
      methods: [
        {
          type: "api",
          label: "CodeZ API key",
          placeholder: "sk-…",
          // no authorize: magpie asks the key, then keeps these answers
          // as the account's metadata (baseOf)
          prompts: [
            {
              type: "select",
              key: "base",
              message: "Which CodeZ address should this key's requests go to?",
              messages: { zh: "这把密钥的请求发到哪个 CodeZ 地址？" },
              options: [
                ...BASES.map((b) => ({ label: b.label, value: b.value, hint: b.hint, hints: { zh: b.hintZh } })),
                { label: "Other address…", labels: { zh: "自定义地址…" }, value: CUSTOM, hint: "Type it next: its /v1 base, or only the host", hints: { zh: "下一步填写：/v1 那一级，只填域名会自动补 /v1" } },
              ],
            },
            {
              type: "text",
              key: "customBase",
              message: "Address (its /v1 base)",
              messages: { zh: "地址（/v1 那一级）" },
              placeholder: "https://api.codezsy.com/v1",
              when: { key: "base", op: "eq", value: CUSTOM },
              validate: (v) => (normalBase(v) ? undefined : "Type an http(s) address, such as https://api.codezsy.com/v1"),
            },
          ],
        },
      ],
      // magpie puts the key on each request in the header the model's own
      // API takes (x-goog-api-key for a Gemini model's), whichever API the
      // request is on; CodeZ's Responses API reads only Authorization. So
      // the fetch sends the key as a Bearer on each, which every API of
      // CodeZ's takes, and moves a Gemini request to /v1beta (geminiURL)
      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        const base = baseOf(auth)
        return { baseURL: base, apiKey: auth.key, fetch: (url, init) => fetchImpl(geminiURL(url, base), withBearer(init, auth.key)) }
      },
      // CodeZ hides a key's quota from its API (quota_details_hidden), so
      // this only checks the key and says where its balance is
      async usage(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth.key) return {}
        let res
        try {
          res = await listModels(fetchImpl, auth)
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
        return { plan: summary(baseOf(auth), ids), ...(name ? { user: name } : {}), windows: [] }
      },
    },

    provider: {
      id: ID,
      // each key's own models: a key belongs to one group
      async models(provider, { auth, signal } = {}) {
        if (auth?.type !== "api" || !auth.key) return provider.models
        let res
        try {
          res = await listModels(fetchImpl, auth, signal)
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
        const rows = rowsOf(body, baseOf(auth), onlyOf(auth))
        if (!rows) throw new Error("CodeZ sent no model list")
        return rows
      },
    },
  }
}
