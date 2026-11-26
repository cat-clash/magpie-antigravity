const usageCache = new Map()

export function clearUsageCache() {
  usageCache.clear()
}

export async function readUsageCached(fetch, key) {
  const now = Date.now()
  const hit = usageCache.get(key)
  if (hit && now - hit.at < 10 * 60 * 1000) return hit.report
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/key`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return { error: `HTTP ${res.status}`, windows: [] }
    const data = await res.json()
    const report = {
      user: null,
      limit: data?.limit ?? null,
      limit_remaining: data?.limit_remaining ?? null,
      usage: data?.usage ?? null,
      free_daily_limit: data?.free_model_daily_requests?.limit ?? null,
      windows: [
        { name: "key_limit", limit: data?.limit ?? null, remaining: data?.limit_remaining ?? null },
        { name: "free_models_daily", limit: data?.free_model_daily_requests?.limit ?? null, used: data?.free_model_daily_requests?.used ?? null },
      ],
    }
    usageCache.set(key, { at: now, report })
    return report
  } catch (err) {
    return { error: err?.message ?? "usage fetch failed", windows: [] }
  }
}
