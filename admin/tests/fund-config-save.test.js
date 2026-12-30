// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { saveFundConfig } from '../src/utils/fundConfigSave.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const nested = { enabled: true, regime: { depositedCapital: 1500, maxUsdcDeployed: 1200 } }

const saveWith = async (status, body) => {
  mockApi(['PUT /api/coinbase/config?pair=BTC-USD'], () => jsonReply(body, status))
  return saveFundConfig('coinbase', '?pair=BTC-USD', { regime: { aggressiveness: 'moderate' } })
}

describe('saveFundConfig', () => {
  it('sends one PUT to the nested fund config route with the body as given', async () => {
    const api = mockApi(['PUT /api/gemini/config?pair=ETH-USD'], () => jsonReply({ success: true, persisted: true, applied: true, config: nested }, 200))
    await saveFundConfig('gemini', '?pair=ETH-USD', { regime: { enabled: false } })
    expect(api.calls).toHaveLength(1)
    expect(api.calls[0].method).toBe('PUT')
    expect(new URL(api.calls[0].url).pathname + new URL(api.calls[0].url).search).toBe('/api/gemini/config?pair=ETH-USD')
    expect(await api.calls[0].json()).toEqual({ regime: { enabled: false } })
  })

  it('sends no query when the fund has no pair', async () => {
    const api = mockApi(['PUT /api/coinbase/config'], () => jsonReply({ success: true, applied: true }, 200))
    await saveFundConfig('coinbase', '', { dryRun: true })
    expect(api.calls).toHaveLength(1)
  })

  it('maps a 200 applied reply to applied and returns the nested config', async () => {
    const result = await saveWith(200, { success: true, persisted: true, applied: true, config: nested })
    expect(result).toMatchObject({ kind: 'applied', message: '', config: nested, status: 200 })
    expect(result.data.config).toBe(result.config)
  })

  it('maps a 200 persisted reply with applied false to notApplied', async () => {
    const result = await saveWith(200, { success: true, persisted: true, applied: false, config: nested })
    expect(result).toMatchObject({ kind: 'notApplied', status: 200, config: nested })
    expect(result.message).toContain('Save again to retry')
  })

  it('maps a 503 persisted reply to notApplied with the server reason', async () => {
    const result = await saveWith(503, { success: false, persisted: true, applied: false, error: 'Config was saved but the live engine did not apply it: timeout', config: nested })
    expect(result).toMatchObject({ kind: 'notApplied', status: 503, message: 'Config was saved but the live engine did not apply it: timeout', config: nested })
  })

  it('maps a 400 with errors[] to rejected and keeps the raw body', async () => {
    const body = { success: false, errors: ['regime.maxUsdcDeployed must be at least 0'] }
    const result = await saveWith(400, body)
    expect(result).toMatchObject({ kind: 'rejected', status: 400, config: null, data: body })
    expect(result.message).toContain('must be at least 0')
  })

  it('maps a 500 without errors[] to failed', async () => {
    const result = await saveWith(500, { success: false })
    expect(result).toMatchObject({ kind: 'failed', status: 500, message: 'Could not save settings: the server encountered an internal error. The request may have been applied; refresh status and check the engine logs before retrying.' })
  })

  it('maps a 2xx reply that is not applied and not persisted to failed', async () => {
    expect(await saveWith(200, { success: true, applied: false })).toMatchObject({ kind: 'failed' })
  })

  it('maps status 0 to failed and shows the client error', async () => {
    mockApi(['PUT /api/coinbase/config?pair=BTC-USD'], vi.fn().mockRejectedValue(new Error('Failed to fetch')))
    const result = await saveFundConfig('coinbase', '?pair=BTC-USD', { dryRun: true })
    expect(result).toMatchObject({ kind: 'failed', status: 0, message: 'Failed to fetch', config: null, data: null })
  })
})
