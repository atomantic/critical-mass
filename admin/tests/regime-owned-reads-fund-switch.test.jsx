import { expect, it } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import useDcaConversion from '../src/components/regime/useDcaConversion'
import { mockApi } from './fixtures/vitestApi'

// A stopped fund's Simple DCA state read must never surface another fund's
// state after the selection changes, and a failed read must recover on retry.
it('drops the previous fund DCA state when the fund changes mid-read and recovers on retry', async () => {
  const slow = Promise.withResolvers()
  let failBeta = true
  mockApi({
    'GET /api/coinbase/state?pair=BTC-USD': () => slow.promise,
    'GET /api/coinbase/state?pair=ETH-USD': () => (failBeta
      ? new Response('nope', { status: 500 })
      : { fund: 'eth' }),
  })
  const props = pair => ({
    exchange: 'coinbase', pairQuery: `?pair=${pair}`, status: {}, isRunning: false,
    addToast: () => {}, fetchStatus: () => {}, fetchFills: () => {},
  })
  const { result, rerender } = renderHook(({ pair }) => useDcaConversion(props(pair)), { initialProps: { pair: 'BTC-USD' } })
  rerender({ pair: 'ETH-USD' })
  await waitFor(() => expect(result.current.dcaStateError).toBeTruthy())
  await act(async () => { slow.resolve({ fund: 'btc' }) })
  expect(result.current.dcaState).toBeNull()

  failBeta = false
  await act(async () => { await result.current.retryDcaState() })
  expect(result.current.dcaState).toEqual({ fund: 'eth' })
  expect(result.current.dcaStateError).toBeNull()
})
