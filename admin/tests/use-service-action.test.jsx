import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import useServiceAction from '../src/hooks/useServiceAction'

it('keeps the action busy through completion and ignores overlapping calls', async () => {
  const request = Promise.withResolvers()
  const refresh = Promise.withResolvers()
  const action = vi.fn(() => request.promise)
  const onDone = vi.fn(() => refresh.promise)
  const { result } = renderHook(() => useServiceAction(action, { onDone }))
  let pending
  act(() => {
    pending = result.current.run('start')
    result.current.run('stop')
  })
  expect(result.current.busy).toBe(true)
  expect(action.mock.calls).toEqual([['start']])

  await act(async () => { request.resolve('started') })
  expect(onDone).toHaveBeenCalledWith('started')
  expect(result.current.busy).toBe(true)
  await act(async () => {
    refresh.resolve()
    await expect(pending).resolves.toBe('started')
  })
  expect(result.current.busy).toBe(false)
})

it('clears busy after a failed request and allows a retry', async () => {
  const action = vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue('started')
  const onDone = vi.fn()
  const { result } = renderHook(() => useServiceAction(action, { onDone }))

  await act(async () => {
    await expect(result.current.run()).rejects.toThrow('Unavailable')
  })
  expect(onDone).not.toHaveBeenCalled()
  expect(result.current.busy).toBe(false)

  await act(async () => {
    await expect(result.current.run()).resolves.toBe('started')
  })
  expect(onDone).toHaveBeenCalledOnce()
  expect(result.current.busy).toBe(false)
})
