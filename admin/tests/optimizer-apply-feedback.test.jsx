import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import Optimizer from '../src/components/Optimizer'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

const params = { intervalType: '1hour', intervals: 100, intervalBuyAmount: 50, sellMarkupPercent: 4, holdbackPercent: 0, period: '30D' }
const cached = {
  cached: true, fundSize: 5000, duration: 1000, totalCombinations: 1,
  config: { intervals: ['1hour'], markups: [4], periods: ['30D'] },
  topResults: [], bestResult: { metrics: { totalValue: 6000, roi: 20, fillRate: 50 }, params },
}

async function applyBest(reply) {
  fakeRealtime({ shared: true })
  const api = mockApi({
    'GET /api/coinbase/optimizer/cache?pair=BTC-USD': cached,
    'PUT /api/coinbase/config?pair=BTC-USD': reply,
  })
  const onApply = vi.fn()
  render(<Optimizer exchange="coinbase" pair="BTC-USD" onApply={onApply} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Apply Best Settings to Config' }))
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Apply Settings' })) })
  const [write] = api.calls.filter(call => call.method === 'PUT')
  return { onApply, write }
}

describe('Optimizer apply feedback', () => {
  it('sends the tested allocation through PUT /config and confirms when applied', async () => {
    const { onApply, write } = await applyBest(() => jsonReply({ success: true, persisted: true, applied: true, config: {} }, 200))
    expect(write.method).toBe('PUT')
    expect(await write.json()).toEqual({ totalAllocation: 5000, intervalType: '1hour', intervalsToSpread: 100, sellMarkupPercent: 4, holdbackPercent: 0 })
    expect((await screen.findByRole('alert')).textContent).toContain('Settings Applied')
    expect(onApply).toHaveBeenCalledOnce()
  })

  it('warns, and still refreshes, when the settings were saved but the engine did not apply them', async () => {
    const { onApply } = await applyBest(() => jsonReply({ success: false, persisted: true, applied: false, error: 'engine unavailable' }, 503))
    const toast = await screen.findByRole('alert')
    expect(toast.textContent).toContain('Settings Saved')
    expect(toast.textContent).toContain('engine unavailable')
    expect(onApply).toHaveBeenCalledOnce()
  })

  it('reports a rejected save and keeps the dialog action available', async () => {
    const { onApply } = await applyBest(() => jsonReply({ success: false, errors: ['totalAllocation: must be positive'] }, 400))
    const toast = await screen.findByRole('alert')
    expect(toast.textContent).toContain('Apply Failed')
    expect(toast.textContent).toContain('Allocation: must be positive')
    expect(onApply).not.toHaveBeenCalled()
  })
})
