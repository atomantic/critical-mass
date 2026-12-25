import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'

import { useLogStream } from '../src/hooks/useLogStream'
import PositionTracker from '../src/components/updown/PositionTracker'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

const api = vi.hoisted(() => ({
  apiDelete: vi.fn(),
  apiPut: vi.fn(),
}))
vi.mock('../src/utils/apiClient', () => ({
  apiDelete: api.apiDelete,
  apiPut: api.apiPut,
  describeMutationFailure: (_res, fallback) => fallback,
}))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('useLogStream flush while disconnected', () => {
  it('does not start a flush that can never receive a reply', () => {
    vi.useFakeTimers()
    fakeRealtime({ shared: true, startConnected: false })
    const emit = vi.spyOn(getRealtimeClient(), 'emit')
    const { result } = renderHook(() => useLogStream('critical-mass-coinbase', { lines: 10 }))
    act(() => result.current.flush())
    expect(result.current.flushing).toBe(false)
    expect(emit).not.toHaveBeenCalledWith('logs:flush', expect.anything())
  })
})

describe('PositionTracker clear race', () => {
  const position = { entryPrice: 97500, contracts: 1, direction: 'up' }

  it('keeps a new entry typed right after Clear when a null status arrives', async () => {
    api.apiDelete.mockResolvedValue({ ok: true })
    const { rerender } = render(<PositionTracker initialPosition={position} currentPrice={98000} priceFresh />)
    expect(screen.getByLabelText(/Entry Price/).value).toBe('97500')

    fireEvent.click(screen.getByRole('button', { name: /Clear tracker/ }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear tracker' }))
    await waitFor(() => expect(screen.getByLabelText(/Entry Price/).value).toBe(''))

    fireEvent.change(screen.getByLabelText(/Entry Price/), { target: { value: '98100' } })
    rerender(<PositionTracker initialPosition={null} currentPrice={98000} priceFresh />)
    expect(screen.getByLabelText(/Entry Price/).value).toBe('98100')
  })

  it('still clears the form when the position is removed elsewhere', () => {
    const { rerender } = render(<PositionTracker initialPosition={position} currentPrice={98000} priceFresh />)
    rerender(<PositionTracker initialPosition={null} currentPrice={98000} priceFresh />)
    expect(screen.getByLabelText(/Entry Price/).value).toBe('')
  })
})
