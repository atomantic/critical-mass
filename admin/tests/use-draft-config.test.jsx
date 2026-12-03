import { act, cleanup, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '../src/components/ui/Toast'
import { useDraftConfig } from '../src/hooks/useDraftConfig'

afterEach(cleanup)

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const beforeUnload = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

describe('useDraftConfig', () => {
  it('rebases a clean form, keeps edits through a refresh and discards to the latest saved values', () => {
    const save = vi.fn()
    const { result, rerender } = renderHook(useDraftConfig, { initialProps: { saved: { limit: 7 }, save } })

    rerender({ saved: { limit: 8 }, save })
    expect(result.current.draft).toEqual({ limit: 8 })
    expect(result.current.dirty).toBe(false)
    expect(beforeUnload()).toBe(false)

    act(() => result.current.setField('limit', 9))
    rerender({ saved: { limit: 10 }, save })
    expect(result.current.draft).toEqual({ limit: 9 })
    expect(result.current.dirty).toBe(true)
    expect(beforeUnload()).toBe(true)

    act(() => result.current.reset())
    expect(result.current.draft).toEqual({ limit: 10 })
    expect(result.current.dirty).toBe(false)
    expect(beforeUnload()).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })

  it('clears the warning when an edit is reverted, even with reordered settings', () => {
    const { result } = renderHook(useDraftConfig, {
      initialProps: { saved: { feed: { enabled: true, count: 2 } } },
    })
    act(() => result.current.setField('feed', { enabled: false, count: 2 }))
    expect(result.current.dirty).toBe(true)
    act(() => result.current.setField('feed', { count: 2, enabled: true }))
    expect(result.current.dirty).toBe(false)
    expect(beforeUnload()).toBe(false)
  })

  it('serializes same-turn submissions and retains the confirmed value across an overlapping read', async () => {
    const write = deferred()
    const save = vi.fn(() => write.promise)
    const { result, rerender } = renderHook(useDraftConfig, {
      initialProps: { saved: { limit: 7 }, save },
      wrapper: ToastProvider,
    })

    let pending, duplicate
    act(() => {
      const form = result.current
      form.setField('limit', 9)
      pending = form.submit()
      duplicate = form.submit()
      form.setField('limit', 11)
      form.reset()
    })
    expect(await duplicate).toBe(false)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith({ limit: 9 }, { limit: 7 }, undefined)
    expect(result.current.saving).toBe(true)
    rerender({ saved: { limit: 8 }, save })
    expect(result.current.draft).toEqual({ limit: 9 })

    await act(async () => {
      write.resolve({ limit: 10 })
      expect(await pending).toBe(true)
    })
    expect(result.current.saving).toBe(false)
    expect(result.current.dirty).toBe(false)
    expect(result.current.draft).toEqual({ limit: 10 })
    expect(screen.getByText('Settings saved.')).toBeTruthy()
  })

  it('keeps all unsubmitted values and newer edits after a partial acknowledgement', async () => {
    const write = deferred()
    const save = vi.fn(() => write.promise)
    const { result } = renderHook(useDraftConfig, {
      initialProps: { saved: { spacing: 5, size: 20 }, save, allowEditsDuringSave: true },
    })
    let pending
    act(() => {
      result.current.setField('spacing', 7)
      result.current.setField('size', 40)
      pending = result.current.submit({ patch: { spacing: 7 }, context: 'spacing' })
      result.current.setField('spacing', 8)
    })
    expect(save).toHaveBeenCalledWith({ spacing: 7, size: 20 }, { spacing: 5, size: 20 }, 'spacing')
    await act(async () => {
      write.resolve({ spacing: 7, size: 20 })
      expect(await pending).toBe(true)
    })
    expect(result.current.draft).toEqual({ spacing: 8, size: 40 })
    expect(result.current.dirty).toBe(true)
  })

  it('does not apply an old write after the settings scope changes and returns', async () => {
    const write = deferred()
    const save = vi.fn(() => write.promise)
    const { result, rerender } = renderHook(useDraftConfig, {
      initialProps: { saved: { limit: 7 }, save, scope: 'available' },
    })
    let pending
    act(() => {
      result.current.setField('limit', 9)
      pending = result.current.submit()
    })
    rerender({ saved: null, save, scope: 'unavailable' })
    rerender({ saved: { limit: 8 }, save, scope: 'available' })
    await act(async () => {
      write.resolve({ limit: 9 })
      expect(await pending).toBe(false)
    })
    expect(result.current.draft).toEqual({ limit: 8 })
    expect(result.current.dirty).toBe(false)
  })

  it('keeps a failed draft and uses the server reason while a later retry remains available', async () => {
    const write = deferred()
    const save = vi.fn().mockReturnValueOnce(write.promise).mockResolvedValueOnce({ limit: 9 })
    const { result, rerender } = renderHook(useDraftConfig, {
      initialProps: { saved: { limit: 7 }, save },
      wrapper: ToastProvider,
    })

    let pending
    act(() => {
      result.current.setField('limit', 9)
      pending = result.current.submit()
    })
    rerender({ saved: { limit: 8 }, save })
    await act(async () => {
      write.reject(new Error('Retention exceeds server limit'))
      expect(await pending).toBe(false)
    })
    expect(result.current.saving).toBe(false)
    expect(result.current.dirty).toBe(true)
    expect(result.current.draft).toEqual({ limit: 9 })
    expect(screen.getByText('Retention exceeds server limit')).toBeTruthy()

    await act(async () => { expect(await result.current.submit()).toBe(true) })
    expect(result.current.dirty).toBe(false)
    expect(beforeUnload()).toBe(false)
  })
})
