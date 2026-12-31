import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useOperationLock } from '../src/hooks/useOperationLock'

describe('useOperationLock', () => {
  it('acquires and releases an active lock with the configured owner', () => {
    const releaseFn = vi.fn()
    const lock = {
      acquire: vi.fn(() => releaseFn),
      getGeneration: vi.fn(() => 3),
    }

    const { result } = renderHook(() => useOperationLock(lock, 'manual'))

    expect(result.current.hasLock()).toBe(true)
    expect(result.current.getGeneration()).toBe(3)

    const release = result.current.acquire()
    expect(lock.acquire).toHaveBeenCalledWith('manual')
    expect(release).toBe(releaseFn)

    release()
    expect(releaseFn).toHaveBeenCalledOnce()
  })

  it('returns null when the shared lock is contested', () => {
    const lock = {
      acquire: vi.fn(() => null),
      getGeneration: vi.fn(() => 1),
    }

    const { result } = renderHook(() => useOperationLock(lock, 'recalc'))

    expect(result.current.acquire()).toBeNull()
    expect(lock.acquire).toHaveBeenCalledWith('recalc')
  })

  it('returns a no-op release callback and standalone defaults when no lock is provided', () => {
    const { result } = renderHook(() => useOperationLock(undefined, 'manual'))

    expect(result.current.hasLock()).toBe(false)
    expect(result.current.getGeneration()).toBe(0)

    const release = result.current.acquire()
    expect(typeof release).toBe('function')
    expect(() => release()).not.toThrow()
  })

  it('returns 0 from getGeneration when the lock does not expose getGeneration', () => {
    const lock = {
      acquire: vi.fn(() => () => {}),
    }

    const { result } = renderHook(() => useOperationLock(lock, 'recalc'))

    expect(result.current.hasLock()).toBe(true)
    expect(result.current.getGeneration()).toBe(0)
  })

  it('tracks dynamic operationLock prop updates while keeping callbacks referentially stable', () => {
    const releaseA = vi.fn()
    const lockA = {
      acquire: vi.fn(() => releaseA),
      getGeneration: vi.fn(() => 2),
    }
    const releaseB = vi.fn()
    const lockB = {
      acquire: vi.fn(() => releaseB),
      getGeneration: vi.fn(() => 7),
    }

    const { result, rerender } = renderHook(
      ({ lock, owner }) => useOperationLock(lock, owner),
      { initialProps: { lock: undefined, owner: 'recalc' } },
    )

    const initialAcquire = result.current.acquire
    const initialGetGeneration = result.current.getGeneration
    const initialHasLock = result.current.hasLock

    expect(result.current.hasLock()).toBe(false)
    expect(result.current.getGeneration()).toBe(0)

    // Transition from standalone (undefined) -> lockA
    rerender({ lock: lockA, owner: 'recalc' })
    expect(result.current.acquire).toBe(initialAcquire)
    expect(result.current.getGeneration).toBe(initialGetGeneration)
    expect(result.current.hasLock).toBe(initialHasLock)
    expect(result.current.hasLock()).toBe(true)
    expect(result.current.getGeneration()).toBe(2)
    expect(result.current.acquire()).toBe(releaseA)
    expect(lockA.acquire).toHaveBeenCalledWith('recalc')

    // Transition from lockA -> lockB
    rerender({ lock: lockB, owner: 'recalc' })
    expect(result.current.acquire).toBe(initialAcquire)
    expect(result.current.getGeneration).toBe(initialGetGeneration)
    expect(result.current.hasLock).toBe(initialHasLock)
    expect(result.current.hasLock()).toBe(true)
    expect(result.current.getGeneration()).toBe(7)
    expect(result.current.acquire()).toBe(releaseB)
    expect(lockB.acquire).toHaveBeenCalledWith('recalc')

    // Transition from lockB -> null (standalone)
    rerender({ lock: null, owner: 'recalc' })
    expect(result.current.acquire).toBe(initialAcquire)
    expect(result.current.getGeneration).toBe(initialGetGeneration)
    expect(result.current.hasLock).toBe(initialHasLock)
    expect(result.current.hasLock()).toBe(false)
    expect(result.current.getGeneration()).toBe(0)
    const noopRelease = result.current.acquire()
    expect(typeof noopRelease).toBe('function')
    expect(() => noopRelease()).not.toThrow()
  })
})
