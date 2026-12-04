import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import Dashboard from '../src/components/Dashboard'
import useDcaConversion from '../src/components/regime/useDcaConversion'
import LegacyDcaPanel from '../src/components/regime/LegacyDcaPanel'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })

const ok = body => Response.json(body)
const fail = (status, body = {}) => jsonReply(body, status)

it('DCA state read failure keeps dcaState null, reports the error and recovers on retry', async () => {
  let down = true
  mockApi(['GET /api/coinbase/state'], async () => down ? fail(500, { error: 'boom', orders: [{ status: 'pending' }] }) : ok({ orders: [{ status: 'pending' }] }))
  const { result } = renderHook(() => useDcaConversion({ exchange: 'coinbase', pairQuery: '', isRunning: false, addToast: vi.fn() }))
  await waitFor(() => expect(result.current.dcaStateError).toBe('boom'))
  expect(result.current.dcaState).toBeNull()
  down = false
  result.current.retryDcaState()
  await waitFor(() => expect(result.current.dcaState).toEqual({ orders: [{ status: 'pending' }] }))
  expect(result.current.dcaStateError).toBeNull()
})

it('the Simple DCA panel shows an inline error with Retry for a failed DCA read', () => {
  const retry = vi.fn()
  render(<LegacyDcaPanel isRunning={false} dcaState={null} dcaStateError="boom" retryDcaState={retry} handlePreviewConvert={vi.fn()} />)
  expect(screen.getByRole('alert').textContent).toContain('boom')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(retry).toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Convert DCA' })).toBeNull()
})

const summary = {
  config: { productId: 'BTC-USD' },
  state: { orders: [{ id: 'o1', status: 'pending', buyPrice: 1, sellPrice: 2, amount: 1, createdAt: 1 }] },
  stats: { pendingOrders: 1 },
  costBasis: null,
  nextTrade: null,
}

it.each([[503], [504]])('dashboard hides Export to Regime when the regime status read returns %i', async status => {
  const fetchMock = vi.fn(async url => String(url).includes('/regime/status') ? fail(status, { running: false }) : ok({}))
  mockApi(['GET /api/coinbase/regime/status?pair=BTC-USDC', 'GET /api/coinbase/status?pair=BTC-USDC'], fetchMock)
  render(<Dashboard pair="BTC-USDC" summary={summary} onRefresh={vi.fn()} exchange="coinbase" />)
  await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/regime/status'))).toBe(true))
  expect(await screen.findByText(/Pending Sell Orders/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Export to Regime' })).toBeNull()
})

it('dashboard shows Export to Regime when status reads successfully as not running', async () => {
  mockApi(['GET /api/coinbase/regime/status?pair=BTC-USDC', 'GET /api/coinbase/status?pair=BTC-USDC'], async url => String(url).includes('/regime/status') ? ok({ running: false }) : ok({}))
  render(<Dashboard pair="BTC-USDC" summary={summary} onRefresh={vi.fn()} exchange="coinbase" />)
  expect(await screen.findByRole('button', { name: 'Export to Regime' })).toBeTruthy()
})
