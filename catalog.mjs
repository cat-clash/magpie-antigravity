export const BASE = "https://openrouter.ai"

export async function fetchCatalog(fetch, { key, output, includeAliases }) {
  const ck = `catalog:${key}:${output}:${includeAliases}`
  const res = await fetch(`${BASE}/api/v1/models`, {
    headers: { authorization: `Bearer ${key}` },
  })
  if (!res.ok) return {}
  const data = await res.json()
  const list = data?.data ?? []
  const out = {}
  for (const m of list) {
    const id = m.id
    if (!id) continue
    out[id] = {
      name: m.name || id,
      limit: { context: m.context_length ?? 200000, output: m.max_output_tokens ?? 4096 },
      tool_call: true,
      free: Boolean(m.pricing?.prompt === "0" && m.pricing?.completion === "0"),
      modalities: m.output_modalities ?? ["text"],
    }
  }
  return out
}
