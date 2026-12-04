import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import Dashboard from '../src/components/Dashboard'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

const summary = {
  config: { totalAllocation: 1000, productId: 'ETH-USDC', enabled: false, dryRun: true, intervalsToSpread: 10, intervalType: 'daily' },
  state: { usdcFundSize: 900, assetReserves: 0, orders: [] },
  stats: { totalBuys: 0, totalSells: 0, pendingOrders: 0, allocationUsed: 0, allocationRemaining: 1000, intervalsRun: 0, totalFees: 0, totalRebates: 0, netFees: 0, realizedProfit: 0 },
  costBasis: {}, nextTrade: { enabled: false, remaining: 1000, nextTradeAmount: 100 },
}

async function renderToggle(reply) {
  fakeRealtime({ shared: true })
  const api = mockApi({
    'GET /api/coinbase/status?pair=ETH-USDC': { currentPrice: 2000 },
    'GET /api/coinbase/regime/status?pair=ETH-USDC': { running: true },
    'PUT /api/coinbase/config?pair=ETH-USDC': reply,
  })
  const onRefresh = vi.fn()
  await act(async () => { render(<Dashboard exchange="coinbase" pair="ETH-USDC" summary={summary} onRefresh={onRefresh} />) })
  const writes = () => api.calls.filter(call => call.method === 'PUT')
  return { onRefresh, writes }
}

describe('Simple DCA dashboard config toggles', () => {
  it.each([
    ['Automation', { enabled: true }],
    ['Dry Run', { dryRun: false }],
  ])('sends the %s toggle as one PUT to the fund config route and refreshes', async (label, body) => {
    const { onRefresh, writes } = await renderToggle(() => jsonReply({ success: true, persisted: true, applied: true, config: summary.config }, 200))
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: label })) })
    expect(writes()).toHaveLength(1)
    expect(writes()[0].method).toBe('PUT')
    expect(await writes()[0].json()).toEqual(body)
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('shows the server reason when the engine did not apply the toggle', async () => {
    const { onRefresh } = await renderToggle(() => jsonReply({ success: false, persisted: true, applied: false, error: 'Config was saved but the live engine did not apply it: timeout' }, 503))
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Automation' })) })
    const toast = await screen.findByRole('alert')
    expect(toast.textContent).toContain('Configuration Update Failed')
    expect(toast.textContent).toContain('Config was saved but the live engine did not apply it: timeout')
    expect(onRefresh).not.toHaveBeenCalled()
  })
})
