// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { createRequestOwner } from '../src/utils/requestOwner.mjs'
import { apiGet, apiPost, apiDelete, apiFetch, onUnauthorized, describeMutationFailure, formatMutationFailure } from '../src/utils/apiClient'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const reply = (status, body) => typeof body === 'string'
  ? new Response(body, { status, headers: { 'Content-Type': 'text/html' } })
  : jsonReply(body, status)


describe('apiClient', () => {
  it('reports the default status of a successful Response as HTTP 200', async () => {
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(Response.json({ price: 1 })))
    expect(await apiGet('/api/x')).toMatchObject({ ok: true, status: 200, data: { price: 1 }, error: null })
  })

  it('returns parsed data on success', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { price: 5 }))
    mockApi(['GET /api/x'], fetchMock)
    expect(await apiGet('/api/x')).toEqual({ ok: true, status: 200, data: { price: 5 }, error: null })
    expect(fetchMock).toHaveBeenCalledWith('/api/x', { method: 'GET', signal: undefined })
  })

  it('sends JSON bodies with a content-type header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { success: true }))
    const api = mockApi(['POST /api/x'], fetchMock)
    await apiPost('/api/x', { a: 1 })
    expect(fetchMock).toHaveBeenCalledWith('/api/x', {
      method: 'POST', signal: undefined, headers: { 'Content-Type': 'application/json' }, body: '{"a":1}',
    })
    expect(await api.calls[0].json()).toEqual({ a: 1 })
  })

  it('surfaces the server reason for an HTTP failure', async () => {
    mockApi(['POST /api/x'], vi.fn().mockResolvedValue(reply(400, { success: false, error: 'bad pair' })))
    expect(await apiPost('/api/x', {})).toMatchObject({ ok: false, status: 400, error: 'bad pair' })
  })

  it('treats a 2xx success:false body as a failure', async () => {
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(reply(200, { success: false, message: 'engine busy' })))
    expect(await apiGet('/api/x')).toMatchObject({ ok: false, status: 200, error: 'engine busy' })
  })

  it('does not throw on a non-JSON 5xx body', async () => {
    mockApi(['DELETE /api/x'], vi.fn().mockResolvedValue(reply(502, '<html>Bad gateway</html>')))
    const result = await apiDelete('/api/x')
    expect(result).toMatchObject({ ok: false, status: 502, data: null })
    expect(result.error).toContain('temporarily unavailable')
    expect(result.error).not.toContain('HTTP 502')
  })

  it('treats a 200 non-JSON body as a failure unless an empty reply is allowed', async () => {
    mockApi(['DELETE /api/x', 'GET /api/x'], () => reply(200, '<html>proxy</html>'))
    expect(await apiGet('/api/x')).toMatchObject({ ok: false, status: 200, data: null })
    expect(await apiDelete('/api/x', { allowEmpty: true })).toMatchObject({ ok: true, data: null, error: null })
  })

  it('reports a network error as a failed result', async () => {
    mockApi(['GET /api/x'], vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    expect(await apiGet('/api/x')).toEqual({ ok: false, status: 0, data: null, error: 'Failed to fetch' })
  })

  it('rethrows an abort', async () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    mockApi(['GET /api/x'], vi.fn().mockRejectedValue(abort))
    await expect(apiGet('/api/x')).rejects.toBe(abort)
  })
})

describe('describeMutationFailure', () => {
  it('flags an unread reply as possibly applied', () => {
    const text = describeMutationFailure({ status: 0, error: 'Failed to fetch' }, 'Import failed')
    expect(text).toContain('Failed to fetch')
    expect(text).toContain('may have reached the server')
  })

  it('passes a server rejection reason through unchanged', () => {
    expect(describeMutationFailure({ status: 400, error: 'Bad price' }, 'Import failed')).toBe('Bad price')
  })

  it('falls back when no reason is present', () => {
    expect(describeMutationFailure({ status: 500, error: null }, 'Import failed')).toBe('Import failed')
  })
})

describe('formatMutationFailure', () => {
  it('combines status === 0 retry-safety guidance with operator error formatting and avoids double periods', () => {
    const text = formatMutationFailure({ status: 0, error: 'Failed to fetch' }, 'Stop failed')
    expect(text).toContain('Failed to fetch')
    expect(text).toContain('may have reached the server')
    expect(text).not.toContain('..')
  })

  it('translates raw IPC failures into plain language while keeping status === 0 retry guidance', () => {
    const text = formatMutationFailure({ status: 0, error: 'IPC request timeout' }, 'Action failed', { exchange: 'kraken' })
    expect(text).toContain('Kraken engine did not respond in time')
    expect(text).toContain('may have reached the server')
    expect(text).not.toContain('IPC')
    expect(text).not.toContain('..')
  })

  it('translates HTTP errors with raw IPC messages and uses fallback when error is absent', () => {
    expect(formatMutationFailure({ status: 503, error: 'IPC not connected' }, 'Save failed', { exchange: 'coinbase' }))
      .toContain('Coinbase engine is offline')
    expect(formatMutationFailure({ status: 500, error: null }, 'Save failed')).toBe('Save failed')
  })
})

describe('onUnauthorized', () => {
  it('notifies subscribers of a 401 from apiGet and still returns the failure', async () => {
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(reply(401, { error: 'Sign in required' })))
    const handler = vi.fn()
    const off = onUnauthorized(handler)
    expect(await apiGet('/api/x')).toMatchObject({ ok: false, status: 401, error: 'Sign in required' })
    expect(handler).toHaveBeenCalledTimes(1)
    off()
  })

  it('notifies on a 401 read through apiFetch and returns the raw response', async () => {
    const raw = Response.json({}, { status: 401 })
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(raw))
    const handler = vi.fn()
    const off = onUnauthorized(handler)
    expect(await apiFetch('/api/x')).toBe(raw)
    expect(handler).toHaveBeenCalledTimes(1)
    off()
  })

  it('stays quiet for other failures and after unsubscribing', async () => {
    const handler = vi.fn()
    const off = onUnauthorized(handler)
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(reply(403, { error: 'no' })))
    await apiGet('/api/x')
    off()
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(reply(401, {})))
    await apiGet('/api/x')
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('request options', () => {
  it('merges custom headers with the JSON content type', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(200, { ok: 1 }))
    mockApi(['POST /api/x'], fetchMock)
    await apiPost('/api/x', { a: 1 }, { headers: { 'X-Operator-Bootstrap': 's' } })
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'X-Operator-Bootstrap': 's', 'Content-Type': 'application/json' })
  })

  it('reads a plain-text body as a string with asText', async () => {
    mockApi(['GET /api/p'], new Response('saved prompt'))
    expect(await apiGet('/api/p', { asText: true })).toMatchObject({ ok: true, data: 'saved prompt' })
  })
})

describe('createRequestOwner default transport', () => {
  it('exposes the reason for the current failed read', async () => {
    mockApi(['GET /api/x'], vi.fn().mockResolvedValue(reply(503, { success: false, error: 'Engine queue full' })))
    const owner = createRequestOwner()
    expect(await owner.read('/api/x')).toMatchObject({
      owned: true, ok: false, status: 503, data: null, error: 'Engine queue full', token: 1,
    })
    expect(fetch).toHaveBeenCalledWith('/api/x', { method: 'GET', signal: owner.getSignal() })
  })
})
