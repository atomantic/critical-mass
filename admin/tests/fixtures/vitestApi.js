import { onTestFinished, vi } from 'vitest'
import { mockApi as install } from './mockApi'

export function mockApi(routes, respond, { manualCleanup = false } = {}) {
  return install(routes, respond, {
    spy: vi.fn,
    stubGlobal: vi.stubGlobal,
    finish: manualCleanup ? undefined : (check) => {
      onTestFinished(() => {
        vi.unstubAllGlobals()
        check()
      })
    },
  })
}

export function jsonReply(data, status, headers) {
  const init = { status, headers }
  return [204, 205, 304].includes(status) ? new Response(null, init) : Response.json(data, init)
}

export function scorecardRoute(days) {
  const now = Date.now()
  const from = new Date(now - days * 86_400_000).toISOString().slice(0, 10)
  const to = new Date(now).toISOString().slice(0, 10)
  return `GET /api/updown/scorecard-analysis?from=${from}&to=${to}`
}
