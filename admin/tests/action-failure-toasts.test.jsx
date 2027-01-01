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
  expect(addToast).toHaveBeenCalledWith({
    type: 'error',
    title: 'Cancel ladder failed',
    message: 'Engine unavailable: IPC socket closed. The request may have been applied; refresh status before retrying.',
  })
})

it('shows the engine refusal reason from either error or message', async () => {
  const refused = setup(reply(400, { success: false, message: 'Engine not running' }))
  await act(() => refused.result.current.handleExecuteCancelLadder())
  expect(refused.addToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Engine not running' }))

  const denied = setup(reply(400, { success: false, error: 'API access is still denied' }))
  await act(() => denied.result.current.handleResumeFromAuthDenied())
  expect(denied.addToast).toHaveBeenCalledWith({ type: 'error', title: 'Resume failed', message: 'API access is still denied' })
})

it('reports mutation-safe guidance when a 502 or 504 response has no readable reason', async () => {
  const { result, addToast } = setup(reply(502, undefined))
  await act(() => result.current.handleResetCycle())
  expect(addToast).toHaveBeenCalledWith({
    type: 'error',
    title: 'Cycle reset failed',
    message: 'The server is temporarily unavailable. The request may have been applied; refresh status before retrying.',
  })

  const timedOut = setup(reply(504, undefined))
  await act(() => timedOut.result.current.handleResetCycle())
  expect(timedOut.addToast).toHaveBeenCalledWith({
    type: 'error',
    title: 'Cycle reset failed',
    message: 'The server is temporarily unavailable. The request may have been applied; refresh status before retrying.',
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
  expect(describeActionFailure(200, { success: false })).toBe('The server reported a failure without giving a reason. Check the engine logs.')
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
    const { promise, resolve } = Promise.withResolvers()
    resolvePost = resolve
    return promise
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

it('handleRollUp toggles busy state, refreshes status/fills without a success toast, and clears confirmation', async () => {
  const addToast = vi.fn()
  const fetchStatus = vi.fn()
  const fetchFills = vi.fn()
  let resolvePost
  mockApi(['POST /api/coinbase/regime/rollup-body'], () => {
    const { promise, resolve } = Promise.withResolvers()
    resolvePost = resolve
    return promise
  })
  const { result } = renderHook(() => useRegimeDashboardActions({
    exchange: 'coinbase', pairQuery: '', addToast,
    fetchStatus, fetchConfig: vi.fn(), fetchFills,
  }))
  act(() => result.current.setRollUpConfirm('body-1'))

  let pending
  act(() => { pending = result.current.handleRollUp('body-1') })
  expect(result.current.rollingUp).toBe(true)
  expect(result.current.rollUpConfirm).toBe('body-1')

  await act(async () => {
    resolvePost(reply(200, { success: true }))
    await pending
  })
  expect(result.current.rollingUp).toBe(false)
  expect(result.current.rollUpConfirm).toBeNull()
  expect(fetchStatus).toHaveBeenCalledTimes(1)
  expect(fetchFills).toHaveBeenCalledTimes(1)
  expect(addToast).not.toHaveBeenCalled()

  act(() => result.current.setRollUpConfirm('body-1'))
  act(() => { pending = result.current.handleRollUp('body-1') })
  expect(result.current.rollingUp).toBe(true)

  await act(async () => {
    resolvePost(reply(400, { success: false, error: 'Merge blocked', status: { running: true } }))
    await pending
  })
  expect(result.current.rollingUp).toBe(false)
  expect(result.current.rollUpConfirm).toBeNull()
  expect(addToast).toHaveBeenCalledWith({ type: 'error', title: 'Roll-up failed', message: 'Merge blocked' })
  expect(fetchStatus).toHaveBeenCalledTimes(2)
  expect(fetchFills).toHaveBeenCalledTimes(1)
})

it('handleCollapseAll toggles busy state, emits success/error toasts, and clears confirmation on both outcomes', async () => {
  const addToast = vi.fn()
  const fetchStatus = vi.fn()
  const fetchFills = vi.fn()
  let resolvePost
  mockApi(['POST /api/coinbase/regime/rollup-all'], () => {
    const { promise, resolve } = Promise.withResolvers()
    resolvePost = resolve
    return promise
  })
  const { result } = renderHook(() => useRegimeDashboardActions({
    exchange: 'coinbase', pairQuery: '', addToast,
    fetchStatus, fetchConfig: vi.fn(), fetchFills,
  }))
  act(() => result.current.setCollapseAllConfirm(true))

  let pending
  act(() => { pending = result.current.handleCollapseAll() })
  expect(result.current.collapsingAll).toBe(true)
  expect(result.current.collapseAllConfirm).toBe(true)

  await act(async () => {
    resolvePost(reply(200, { success: true, message: 'Merged 3 bodies' }))
    await pending
  })
  expect(result.current.collapsingAll).toBe(false)
  expect(result.current.collapseAllConfirm).toBe(false)
  expect(addToast).toHaveBeenCalledWith({ type: 'success', title: 'Collapse complete', message: 'Merged 3 bodies' })
  expect(fetchStatus).toHaveBeenCalledTimes(1)
  expect(fetchFills).toHaveBeenCalledTimes(1)

  act(() => result.current.setCollapseAllConfirm(true))
  act(() => { pending = result.current.handleCollapseAll() })
  expect(result.current.collapsingAll).toBe(true)

  await act(async () => {
    resolvePost(reply(500, { success: false, error: 'Exchange timeout' }))
    await pending
  })
  expect(result.current.collapsingAll).toBe(false)
  expect(result.current.collapseAllConfirm).toBe(false)
  expect(addToast).toHaveBeenCalledWith({
    type: 'error',
    title: 'Collapse failed',
    message: 'Exchange timeout. The request may have been applied; refresh status before retrying.',
  })
  expect(fetchStatus).toHaveBeenCalledTimes(1)
})

it('handleSplitTp guards re-entry, keeps modal open with inline error on failure, and closes with toast on success', async () => {
  const addToast = vi.fn()
  const fetchStatus = vi.fn()
  const fetchFills = vi.fn()
  let resolvePost
  let postCount = 0
  mockApi(['POST /api/coinbase/regime/split-body'], () => {
    postCount++
    const { promise, resolve } = Promise.withResolvers()
    resolvePost = resolve
    return promise
  })
  const { result } = renderHook(() => useRegimeDashboardActions({
    exchange: 'coinbase', pairQuery: '', addToast,
    fetchStatus, fetchConfig: vi.fn(), fetchFills,
  }))

  // No-op when dialog is closed
  await act(() => result.current.handleSplitTp(['o1']))
  expect(postCount).toBe(0)

  act(() => result.current.setSplitTp({ bodyId: 'body-1', bodyLabel: 'Planet 1' }))

  let pending
  act(() => { pending = result.current.handleSplitTp(['o1']) })
  expect(postCount).toBe(1)
  expect(result.current.splittingTp).toBe(true)
  expect(result.current.splitTp).toEqual({ bodyId: 'body-1', bodyLabel: 'Planet 1' })

  // Re-entry guard blocks duplicate submit while splittingTp is true
  await act(() => result.current.handleSplitTp(['o1']))
  expect(postCount).toBe(1)

  await act(async () => {
    resolvePost(reply(400, { success: false, error: 'Order already filled', status: { running: true } }))
    await pending
  })
  expect(result.current.splittingTp).toBe(false)
  expect(result.current.splitTp).toEqual({ bodyId: 'body-1', bodyLabel: 'Planet 1' })
  expect(result.current.splitTpError).toBe('Order already filled')
  expect(addToast).not.toHaveBeenCalled()
  expect(fetchStatus).toHaveBeenCalledTimes(1)
  expect(fetchFills).toHaveBeenCalledTimes(0)

  act(() => { pending = result.current.handleSplitTp(['o1']) })
  expect(result.current.splittingTp).toBe(true)
  expect(result.current.splitTpError).toBe('')

  await act(async () => {
    resolvePost(reply(200, { success: true, message: 'Split saved' }))
    await pending
  })
  expect(result.current.splittingTp).toBe(false)
  expect(result.current.splitTp).toBeNull()
  expect(result.current.splitTpError).toBe('')
  expect(addToast).toHaveBeenCalledWith({ type: 'success', title: 'TP split', message: 'Split saved' })
  expect(fetchStatus).toHaveBeenCalledTimes(2)
  expect(fetchFills).toHaveBeenCalledTimes(1)
})
