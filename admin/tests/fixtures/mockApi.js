import { onTestFinished, vi } from 'vitest'

/**
 * Stub fetch for this test. Route keys include the method, path and any query.
 * A route can return JSON data or a Response (including a pending response).
 * Calls are real Requests and stay readable after a handler reads its copy.
 */
export function mockApi(routes) {
  const calls = []
  const unexpected = []
  const fetch = vi.fn(async (input, init) => {
    const url = input instanceof Request ? input.url : new URL(input, globalThis.location?.href ?? 'http://localhost')
    const request = new Request(input instanceof Request ? input : url, init)
    const { pathname, search } = new URL(request.url)
    const key = `${request.method} ${pathname}${search}`
    calls.push(request)
    if (!Object.hasOwn(routes, key)) {
      unexpected.push(key)
      throw new Error(`Unexpected API request: ${key}`)
    }
    const handler = routes[key]
    const reply = typeof handler === 'function' ? await handler(request.clone()) : handler
    if (reply instanceof Response) return reply.clone()
    return reply === undefined ? new Response(null, { status: 204 }) : Response.json(reply)
  })
  vi.stubGlobal('fetch', fetch)

  // An app can catch the fetch rejection. Still fail the test for a missing route.
  onTestFinished(() => {
    vi.unstubAllGlobals()
    if (unexpected.length) throw new Error(`Unexpected API requests: ${unexpected.join(', ')}`)
  })
  return { calls, fetch }
}
