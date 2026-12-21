import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = { status: null }
vi.mock('../src/hooks/useFundStatus', () => ({
  useFundStatus: () => ({ status: state.status, loading: false, error: null, stale: false, unreachable: false, reload: vi.fn() }),
}))
vi.mock('../src/hooks/useChartDataBuffer', () => ({
  useChartDataBuffer: () => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: vi.fn() }),
}))
import useRegimeDashboardData from '../src/components/regime/useRegimeDashboardData'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const status = (aggressiveness) => ({ isRunning: true, market: {}, position: {}, aggressiveness })
const configGets = () => fetch.mock.calls.filter(([url, o]) => url.includes('/regime/config') && (o?.method ?? 'GET') === 'GET')

describe('config refetch when Auto-follow changes the level', () => {
  beforeEach(() => {
    mockApi([
      'GET /api/coinbase/regime/config?pair=BTC-USDC', 'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC', 'GET /api/presets/aggressiveness',
    ], async () => jsonReply({ config: {}, presets: {}, detailFills: [] }, 200))
  })
  const mount = async (initial) => {
    state.status = status(initial)
    let view
    await act(async () => { view = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC')) })
    return view
  }
  const update = async (view, aggressiveness) => {
    state.status = status(aggressiveness)
    await act(async () => { view.rerender() })
  }
  const agg = (over) => ({ currentLevel: 'moderate', appliedAt: null, ...over })

  it('does not refetch for the first status, or for unrelated status updates', async () => {
    const view = await mount(agg())
    const before = configGets().length
    await update(view, agg())
    await update(view, agg({ used: 0.4 }))
    expect(configGets()).toHaveLength(before)
  })

  it('refetches exactly once when the level changes', async () => {
    const view = await mount(agg())
    const before = configGets().length
    await update(view, agg({ currentLevel: 'conservative', appliedAt: 5 }))
    await update(view, agg({ currentLevel: 'conservative', appliedAt: 5 }))
    expect(configGets()).toHaveLength(before + 1)
  })

  it('refetches when Auto-follow reapplies edited preset values at the same level', async () => {
    const view = await mount(agg({ appliedAt: 5 }))
    const before = configGets().length
    await update(view, agg({ appliedAt: 9 }))
    expect(configGets()).toHaveLength(before + 1)
  })
})
