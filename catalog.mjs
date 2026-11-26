// catalog.mjs — OpenRouter catalog + request prep for the Antigravity plugin.
// BASE must be the API root (…/api/v1): /key, /models, /chat/completions hang off it.
export const BASE = "https://openrouter.ai/api/v1"

// fetchCatalog pulls the public /models listing once per account and shares it
// across accounts for CATALOG_TTL (10 min) in index.mjs.
export async function fetchCatalog(fetch, { key, output, includeAliases }) {
  const res = await fetch(`${BASE}/models`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15000),
  })
  if (!res.ok) return {}
  try {
    const data = await res.json()
    const list = data?.data ?? []
    const out = {}
    for (const m of list) {
      const id = m.id
      if (!id) continue
      out[id] = {
        name: m.name || id,
        limit: {
          context: m.context_length ?? 200000,
          output: m.max_output_tokens ?? 4096,
        },
        tool_call: Boolean(m.supports_tools ?? m.tool_call ?? true),
        reasoning: Boolean(m.supports_reasoning ?? m.reasoning ?? false),
        free: Boolean(
          (m.pricing?.prompt === "0" && m.pricing?.completion === "0") ||
          id.endsWith(":free")
        ),
        modalities: m.output_modalities ?? ["text"],
      }
    }
    return out
  } catch {
    return {}
  }
}

// prepare normalizes a chat request: injects provider.sort when the caller
// asked for price/throughput/latency routing, and keeps the header set stable.
export function prepare(input, init = {}, { sort } = {}) {
  const url = typeof input === "string" ? input : input.url
  const headers = new Headers(init.headers || {})
  if (sort) headers.set("X-Provider-Sort", sort)
  if (!headers.has("Content-Type") && typeof input !== "string") {
    headers.set("Content-Type", "application/json")
  }
  return { url, init: { ...init, headers } }
}
