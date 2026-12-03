/**
 * Route keys include the method, path and any query. A route can return
 * JSON data or a Response. Callers can also list several explicit routes
 * that share a response function. Calls stay readable after a handler reads
 * its copy.
 */
export function mockApi(routes, respond, { spy, stubGlobal, finish } = {}) {
  const calls = []
  const unexpected = []
  const sharedRoutes = Array.isArray(routes)
  const table = sharedRoutes ? Object.fromEntries(routes.map(key => [key, respond])) : routes
  const request = async (input, init) => {
    const url = input instanceof Request ? input : new URL(input, globalThis.location?.href ?? 'http://localhost')
    const incoming = new Request(url, init)
    const { pathname, search } = new URL(incoming.url)
    const key = `${incoming.method} ${pathname}${search}`
    calls.push(incoming)
    if (!Object.hasOwn(table, key)) {
      unexpected.push(key)
      throw new Error(`Unexpected API request: ${key}`)
    }
    const handler = table[key]
    const reply = typeof handler === 'function'
      ? await (sharedRoutes ? handler(input, init) : handler(incoming.clone()))
      : handler
    if (reply instanceof Response) return typeof handler === 'function' ? reply : reply.clone()
    return reply === undefined ? new Response(null, { status: 204 }) : Response.json(reply)
  }
  const fetch = spy ? spy(request) : request
  if (stubGlobal) stubGlobal('fetch', fetch)
  else globalThis.fetch = fetch
  const assertComplete = () => {
    if (unexpected.length) throw new Error(`Unexpected API requests: ${unexpected.join(', ')}`)
  }
  finish?.(assertComplete)
  return { calls, fetch, assertComplete }
}
