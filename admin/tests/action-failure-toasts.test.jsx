import { expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import useRegimeDashboardActions from '../src/components/regime/useRegimeDashboardActions'
import { describeActionFailure } from '../src/utils/actionFailure.mjs'
import { mockApi } from './fixtures/vitestApi'


const reply = (status, body) => body === undefined
  ? new Response('<html>Bad gateway</html>', { status })
  : Response.json(body, { status })

function setup(response) {
  const addToast = vi.fn()
  mockApi([
    'POST /api/coinbase/regime/cancel-ladder',
    'POST /api/coinbase/regime/clear-body-tp',
    'POST /api/coinbase/regime/reset-cycle',
    'POST /api/coinbase/regime/resume',
    'POST /api/coinbase/regime/resume-drawdown',
    'POST /api/coinbase/regime/set-body-tp',
  ], async () => response.clone())
  const { result } = renderHook(() => useRegimeDashboardActions({
    exchange: 'coinbase', pairQuery: '', addToast,
    setSocketStatus: vi.fn(), fetchStatus: vi.fn(), fetchConfig: vi.fn(), fetchFills: vi.fn(),
  }))
  return { result, addToast }
}

it('names the engine outage when cancelling the ladder fails with the gateway error body', async () => {
  const { result, addToast } = setup(reply(503, { success: false, error: 'Engine unavailable: IPC socket closed' }))
  await act(() => result.current.handleExecuteCancelLadder())
  expect(addToast).toHaveBeenCalledWith({ type: 'error', title: 'Cancel ladder failed', message: 'Engine unavailable: IPC socket closed' })
})

it('shows the engine refusal reason from either error or message', async () => {
  const refused = setup(reply(400, { success: false, message: 'Engine not running' }))
  await act(() => refused.result.current.handleExecuteCancelLadder())
  expect(refused.addToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Engine not running' }))

  const denied = setup(reply(400, { success: false, error: 'API access is still denied' }))
  await act(() => denied.result.current.handleResumeFromAuthDenied())
  expect(denied.addToast).toHaveBeenCalledWith({ type: 'error', title: 'Resume failed', message: 'API access is still denied' })
})

it('reports the HTTP status and where to look when the response has no readable reason', async () => {
  const { result, addToast } = setup(reply(502, undefined))
  await act(() => result.current.handleResetCycle())
  expect(addToast).toHaveBeenCalledWith({
    type: 'error',
    title: 'Cycle reset failed',
    message: 'The server rejected the request (HTTP 502) without giving a reason. Check the engine logs.',
  })
})

it('prefers a non-blank error over message and ignores blank text', () => {
  expect(describeActionFailure(400, { error: ' Fund is closed ', message: 'ignored' })).toBe('Fund is closed')
  expect(describeActionFailure(500, { error: '  ', message: 'Engine busy' })).toBe('Engine busy')
  expect(describeActionFailure(400, {
    error: ' ', errors: [' First issue ', null, ' ', 'Second issue'], message: 'Generic message',
  })).toBe('First issue; Second issue')
  expect(describeActionFailure(400, { error: 'Server reason', errors: ['Ignored detail'] })).toBe('Server reason')
  expect(describeActionFailure(undefined, null)).toBe('The server sent an unreadable response. Check the engine logs.')
  expect(describeActionFailure(200, { success: false })).toBe('The server reported a failure (HTTP 200) without giving a reason. Check the engine logs.')
})

it('keeps TP edit failures inline without spawning background error toasts', async () => {
  const { result, addToast } = setup(reply(400, { success: false, error: 'TP below floor' }))
  act(() => result.current.setTpEditModal({ bodyId: 'b1', inputValue: '2', priceValue: '90', avgPrice: 100 }))
  await act(() => result.current.handleSetTp('price'))
  expect(result.current.tpError).toBe('Limit price must be above average cost')
  expect(addToast).not.toHaveBeenCalled()

  await act(() => result.current.handleSetTp('pct'))
  expect(result.current.tpError).toBe('TP below floor')
  expect(result.current.tpEditModal).not.toBeNull()
  expect(addToast).not.toHaveBeenCalled()

  await act(() => result.current.handleClearManualTp())
  expect(result.current.tpError).toBe('TP below floor')
  expect(addToast).not.toHaveBeenCalled()
})

it('handleResumeDrawdown guards double-submit, keeps modal open with inline error on failure, and closes on success', async () => {
  const addToast = vi.fn()
  const fetchStatus = vi.fn(async () => {})
  let resolvePost
  let postCount = 0
  mockApi(['POST /api/coinbase/regime/resume-drawdown'], () => {
    postCount++
    return new Promise(resolve => { resolvePost = resolve })
  })
  const { result } = renderHook(() => useRegimeDashboardActions({
    exchange: 'coinbase', pairQuery: '', addToast,
    fetchStatus, fetchConfig: vi.fn(), fetchFills: vi.fn(),
  }))
  act(() => result.current.setDrawdownResumeConfirm(true))

  let p1, p2
  act(() => {
    p1 = result.current.handleResumeDrawdown()
    p2 = result.current.handleResumeDrawdown()
  })
  expect(postCount).toBe(1)
  expect(result.current.resumingDrawdown).toBe(true)
  expect(result.current.drawdownResumeConfirm).toBe(true)

  await act(async () => {
    resolvePost(reply(400, { success: false, error: 'Fund equity is depleted ($0.00)' }))
    await Promise.all([p1, p2])
  })
  expect(result.current.resumingDrawdown).toBe(false)
  expect(result.current.drawdownResumeConfirm).toBe(true)
  expect(result.current.drawdownResumeError).toBe('Fund equity is depleted ($0.00)')
  expect(addToast).not.toHaveBeenCalled()

  act(() => { p1 = result.current.handleResumeDrawdown() })
  await act(async () => {
    resolvePost(reply(200, { success: true }))
    await p1
  })
  expect(fetchStatus).toHaveBeenCalledTimes(1)
  expect(result.current.drawdownResumeConfirm).toBe(false)
  expect(result.current.drawdownResumeError).toBe('')
})
