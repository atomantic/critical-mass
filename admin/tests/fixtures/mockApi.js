const asUrl = input => new URL(input instanceof Request ? input.url : input, globalThis.location?.href ?? 'http://localhost')
const asRequest = (input, init) => new Request(input instanceof Request ? input : asUrl(input), init)

function routeKey(table, input, init) {
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  const direct = `${method} ${input}`
  if (typeof input === 'string' && Object.hasOwn(table, direct)) return direct
  const { pathname, search } = asUrl(input)
  return `${method} ${pathname}${search}`
}

/**
 * Route keys include the method, path and any query. A route can return
 * JSON data or a Response. A list of routes shares a responder that receives
 * the original fetch arguments. Route-table functions receive a Request.
 */
export function mockApi(routes, respond, { spy, stubGlobal, finish } = {}) {
  const unexpected = []
  const sharedRoutes = Array.isArray(routes)
  const table = sharedRoutes ? Object.fromEntries(routes.map(key => [key, respond])) : routes
  const rawCalls = []
  // Most handlers and assertions only need the original fetch arguments.
  // Materialize Request records once the test reads `calls`.
  let calls
  const request = async (input, init) => {
    const incoming = calls || input instanceof Request ? asRequest(input, init) : undefined
    if (calls) calls.push(incoming)
    else rawCalls.push(incoming ?? [input, init])
    const key = routeKey(table, input, init)
    if (!Object.hasOwn(table, key)) {
      unexpected.push(key)
      throw new Error(`Unexpected API request: ${key}`)
    }
    const handler = table[key]
    const reply = typeof handler === 'function'
      ? await (sharedRoutes ? handler(input, init) : handler(incoming?.clone() ?? asRequest(input, init)))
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
  return {
    get calls() {
      if (!calls) {
        calls = rawCalls.map(call => Array.isArray(call) ? asRequest(...call) : call)
        rawCalls.length = 0
      }
      return calls
    },
    fetch,
    assertComplete,
  }
}
