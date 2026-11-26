import { BASE, fetchCatalog } from "./catalog.mjs"
import { prepare } from "./request.mjs"
import { clearUsageCache, readUsageCached } from "./usage.mjs"

// Egress proxy: OpenRouter answers 403 "This model is not available in your
// region" when the request leaves from a blocked region. Point this at a US
// exit (residential or datacenter) via plugin options or env.
function resolveProxy(options) {
  return options?.proxy || process.env.ANTIGRAVITY_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ""
}

// bun/undici fetch takes `proxy` per request; keep the global fetch when unset.
function proxiedFetch(proxy) {
  if (!proxy) return fetch
  return (url, init = {}) => fetch(url, { ...init, proxy })
}

const PROVIDER = "antigravity-openrouter"
const ICON = "https://cdn.simpleicons.org/google"

const CATALOG_TTL = 10 * 60 * 1000
const catalogCache = new Map()

const AUTO = {
  name: "Antigravity Auto",
  limit: { context: 2000000, output: 8192 },
  tool_call: true,
}

// Offline fallback catalog – same zero-price text models Antigravity can serve
// before the first /models refresh.
const FREE_MODELS = {
  "openrouter/auto": AUTO,
  "baidu/ernie-5.5-flash-preview:free": { name: "Baidu ERNIE-5.5-Flash-Preview (free)", limit: { context: 1024000, output: 921600 }, tool_call: true, reasoning: true, free: true },
  "google/gemma-4-26b-a4b-it:free": { name: "Google Gemma 4 26B (free)", limit: { context: 262144, output: 32768 }, tool_call: true, free: true },
  "google/gemma-4-31b-it:free": { name: "Google Gemma 4 31B (free)", limit: { context: 262144, output: 32768 }, tool_call: true, free: true },
  "inclusionai/ling-3.2-flash:free": { name: "inclusionAI Ling 3.2 Flash (free)", limit: { context: 1048576, output: 262144 }, tool_call: true, reasoning: true, free: true },
  "liquid/lfm-3-1.7b:free": { name: "LiquidAI LFM3-1.7B (free)", limit: { context: 262144, output: 8192 }, tool_call: true, reasoning: true, free: true },
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free": { name: "NVIDIA Nemotron 3 Nano Omni (free)", limit: { context: 256000, output: 65536 }, tool_call: true, reasoning: true, free: true },
  "nvidia/nemotron-3-ultra-550b-a55b:free": { name: "NVIDIA Nemotron 3 Ultra (free)", limit: { context: 1000000, output: 65536 }, tool_call: true, reasoning: true, free: true },
  "nvidia/nemotron-3.5-lightning:free": { name: "NVIDIA Nemotron 3.5 Lightning (free)", limit: { context: 1000000, output: 65536 }, tool_call: true, free: true },
  "nvidia/nemotron-3.5-super-vl:free": { name: "NVIDIA Nemotron 3.5 Super VL (free)", limit: { context: 1000000, output: 131072 }, tool_call: true, free: true },
  "openrouter/free": { name: "OpenRouter Free Router", limit: { context: 200000 }, tool_call: true, free: true },
  "particle-ai/particle-1:free": { name: "Particle AI Particle-1 (free)", limit: { context: 1048576, output: 131072 }, tool_call: true, reasoning: true, free: true },
  "recursive/flint-v1.0:free": { name: "Recursive Flint (free)", limit: { context: 262144, output: 235929 }, tool_call: true, free: true },
}

const KEY_RE = /^sk-or-[A-Za-z0-9_\-]+$/

function parseKeyEntries(text) {
  const raw = String(text ?? "")
  if (raw.trimStart().startsWith("{")) {
    try {
      const data = JSON.parse(raw)
      const source = Array.isArray(data?.keys) ? data.keys : []
      const seen = new Set()
      const entries = []
      for (const entry of source) {
        const key = typeof entry === "string" ? entry : entry?.key
        if (typeof key !== "string" || !KEY_RE.test(key) || seen.has(key)) continue
        seen.add(key)
        const email = typeof entry?.email === "string" ? entry.email.trim() : ""
        entries.push({ key, email })
      }
      if (entries.length > 0) return entries
    } catch { /* fall back to line parsing */ }
  }
  const lines = raw.split(/\r?\n/)
  const seen = new Set()
  const entries = []
  for (const line0 of lines) {
    const line = line0.trim()
    if (!line || line.startsWith("#")) continue
    for (const token of line.split(/[\s,;]+/)) {
      const key = token.trim()
      if (!KEY_RE.test(key) || seen.has(key)) continue
      seen.add(key)
      entries.push({ key, email: "" })
    }
  }
  return entries
}

function parseKeyText(text) {
  return parseKeyEntries(text).map((entry) => entry.key)
}

const shortId = (key) => `key-${key.slice(-6)}`

const VERIFY_TIMEOUT = 15000
const VERIFY_RETRY_DELAYS = [500, 1500]

async function errorReason(res) {
  try {
    const body = await res.json()
    const message = body?.error?.message ?? body?.message
    return typeof message === "string" && message ? message.slice(0, 200) : ""
  } catch { return "" }
}

function keyFacts(data) {
  if (!data || typeof data !== "object") return {}
  const facts = {}
  const round = (n) => Math.round(n * 1e4) / 1e4
  if (typeof data.limit === "number") facts.limit = round(data.limit)
  if (typeof data.limit_remaining === "number") facts.limit_remaining = round(data.limit_remaining)
  if (typeof data.usage === "number") facts.usage = round(data.usage)
  if (typeof data.is_free_tier === "boolean") facts.free_tier = data.is_free_tier
  const free = data.free_model_daily_requests
  if (free && typeof free.limit === "number") facts.free_daily_limit = free.limit
  if (typeof data.label === "string" && data.label) facts.label = data.label
  return facts
}

async function importKeys(entries, { signal, verify } = {}) {
  const items = entries.map((entry) => typeof entry === "string" ? { key: entry, email: "" } : entry)
  const out = []
  const verifyKey = verify === false ? null : async (key) => {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), VERIFY_TIMEOUT)
    try {
      let res
      for (let attempt = 0; ; attempt++) {
        res = await fetch(`${BASE}/key`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: ctl.signal,
        })
        const transient = res.status === 429 || res.status >= 500
        if (!transient || attempt >= VERIFY_RETRY_DELAYS.length) break
        await new Promise((resolve) => setTimeout(resolve, VERIFY_RETRY_DELAYS[attempt]))
      }
      if (res.status === 401 || res.status === 403) {
        const reason = await errorReason(res)
        throw new Error(`key rejected (HTTP ${res.status}${reason ? `: ${reason}` : ""})`)
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      try { return (await res.json())?.data } catch { return undefined }
    } finally {
      clearTimeout(timer)
    }
  }
  const queue = [...items]
  const workers = Array.from({ length: Math.min(8, items.length) }, async () => {
    while (queue.length > 0 && !signal?.aborted) {
      const { key, email } = queue.shift()
      const accountId = shortId(key)
      try {
        const info = verifyKey ? await verifyKey(key) : null
        out.push({
          type: "success",
          key,
          provider: PROVIDER,
          accountId,
          metadata: { provider: PROVIDER, email: email || accountId, ...(info ? keyFacts(info) : {}) },
        })
      } catch (err) {
        out.push({ type: "failed", error: String(err?.message ?? err), accountId })
      }
    }
  })
  await Promise.all(workers)
  return out
}

export const OpenRouterPlugin = async ({ client } = {}, options) => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: "Antigravity OpenRouter",
      npm: "@ai-sdk/openai-compatible",
      api: BASE,
      models: { ...FREE_MODELS },
      // `magpie quota` reads these; without them the balance plugin reports
      // "not configured · no balance endpoint known for it".
      balanceUrl: `${BASE}/key`,
      balanceField: "limit_remaining",
      balance: { url: `${BASE}/key`, field: "limit_remaining" },
    }
  },

  auth: {
    provider: PROVIDER,
    icon: ICON,
    maxConcurrency: 8,
    methods: [{ type: "api", label: "Antigravity / OpenRouter API key", placeholder: "sk-or-v1-…" }],
    importFrom: { en: "Antigravity keys.txt (one key per line, # comments)", zh: "Antigravity keys.txt（每行一个 Key，# 注释）" },
    importFroms: { en: "Antigravity keys.txt (one key per line)", zh: "Antigravity keys.txt（每行一个 Key）" },
    async import(texts, { signal } = {}) {
      const list = Array.isArray(texts) ? texts : [texts]
      const entries = list.flatMap((t) => parseKeyEntries(t)).slice(0, 100)
      return await importKeys(entries, { signal, verify: options?.verifyImport !== false })
    },
    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return {}
      const referer = options?.referer || "https://antigravity.google"
      const title = options?.title || "antigravity"
      const proxy = resolveProxy(options)
      const pf = proxiedFetch(proxy)
      return {
        baseURL: BASE,
        apiKey: auth.key,
        headers: {
          "HTTP-Referer": referer,
          "X-OpenRouter-Title": title,
          "X-Title": title,
        },
        async fetch(input, init) {
          const sent = prepare(input, init, { sort: options?.sort })
          return pf(sent.url, sent.init)
        },
      }
    },
    async usage(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return { error: "Antigravity key missing for this account", windows: [] }
      const report = await readUsageCached(proxiedFetch(resolveProxy(options)), auth.key)
      return report
    },
  },

  provider: {
    id: PROVIDER,
    async models(provider, { auth } = {}) {
      const freeOnly = options?.freeOnly === true
      const pf = proxiedFetch(resolveProxy(options))
      const usable = (models) => {
        if (!freeOnly) return models
        const out = {}
        for (const [id, model] of Object.entries(models)) {
          if (model?.free === true || id === "openrouter/auto") out[id] = model
        }
        return out
      }
      if (auth?.type !== "api" || !auth.key) return usable(provider.models)
      const ck = `${options?.output ?? "default"}|${options?.includeAliases === true}`
      const hit = catalogCache.get(ck)
      if (hit && Date.now() - hit.at < CATALOG_TTL) {
        try {
          const probe = await pf(`${BASE}/key`, { headers: { authorization: `Bearer ${auth.key}` } })
          if (probe.status === 401) throw Object.assign(new Error("Antigravity key rejected. Sign in again."), { signIn: "expired" })
        } catch (err) {
          if (err?.signIn === "expired") throw err
        }
        return { ...usable(hit.models) }
      }
      try {
        const listed = await fetchCatalog(pf, {
          key: auth.key,
          output: options?.output,
          includeAliases: options?.includeAliases === true,
        })
        if (Object.keys(listed).length === 0) {
          const fallback = usable({ ...provider.models })
          fallback[Symbol.for("magpie.fellBack")] = true
          return fallback
        }
        catalogCache.set(ck, { at: Date.now(), models: listed })
        return usable(listed)
      } catch (err) {
        if (err?.signIn === "expired") throw err
        return usable(provider.models)
      }
    },
  },
})

// ---------------------------------------------------------------------------
// Free Gemini via Google Gemini Developer API (OpenAI-compatible endpoint).
// Antigravity's own free models (gemini-4-hydrogen / gemini-3.8-flash) are not
// exposed as a public REST API; the supported path for third-party agents is a
// free GEMINI_API_KEY from AI Studio. No OpenRouter credits needed.
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai"
const GEMINI_MODELS = {
  "gemini-4-hydrogen": { name: "Gemini 4 Hydrogen (free tier)", limit: { context: 1048576, output: 65536 }, tool_call: true, reasoning: true, free: true },
  "gemini-3.8-flash": { name: "Gemini 3.8 Flash (free tier)", limit: { context: 1048576, output: 65536 }, tool_call: true, reasoning: true, free: true },
  "gemini-3.5-flash-lite": { name: "Gemini 3.5 Flash Lite (free tier)", limit: { context: 1048576, output: 65536 }, tool_call: true, free: true },
}

export const AntigravityGeminiPlugin = async ({ client } = {}, options) => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider["antigravity-gemini"] ??= {
      name: "Antigravity Gemini (free)",
      npm: "@ai-sdk/openai-compatible",
      api: GEMINI_BASE,
      models: { ...GEMINI_MODELS },
    }
  },
  auth: {
    provider: "antigravity-gemini",
    icon: ICON,
    maxConcurrency: 4,
    methods: [{ type: "api", label: "Google AI Studio API key (free)", placeholder: "AIza…" }],
    async loader(getAuth) {
      const auth = await getAuth()
      if (auth?.type !== "api" || !auth.key) return {}
      return {
        baseURL: GEMINI_BASE,
        apiKey: auth.key,
        async fetch(input, init) {
          const pf = proxiedFetch(resolveProxy(options))
          return pf(typeof input === "string" ? input : input.url, init)
        },
      }
    },
    async usage() {
      // Gemini Developer API has no balance endpoint; quota is per-project at
      // aistudio.google.com/rate-limit. Report the free-tier window honestly.
      return { plan: "Gemini API free tier", windows: [] }
    },
  },
  provider: {
    id: "antigravity-gemini",
    async models(provider) { return provider.models },
  },
})

export const _internal = { PROVIDER, parseKeyText, parseKeyEntries, importKeys, clearCatalogCache: () => catalogCache.clear(), clearUsageCache: () => clearUsageCache() }
