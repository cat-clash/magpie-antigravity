export function prepare(input, init = {}, { sort } = {}) {
  const url = typeof input === "string" ? input : input.url
  const headers = new Headers(init.headers || {})
  if (sort) {
    // forward provider.sort as provider-preference via headers when backend honors it
    headers.set("HTTP-X-Provider-Sort", sort)
  }
  return { url, init: { ...init, headers } }
}
