import React, { useCallback } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { useTradeEvents } from '../src/hooks/useTradeEvents'
import { tradeEventToToast, TOAST_TRADE_EVENT_TYPES } from '../src/utils/tradeEventToToast.mjs'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Mirrors TradeEventListener in App.jsx: every toast-worthy event reaches addToast.
function Listener({ addToast }) {
  const onEvent = useCallback((event) => {
    if (TOAST_TRADE_EVENT_TYPES.has(event.type)) addToast(tradeEventToToast(event))
  }, [addToast])
  useTradeEvents(onEvent)
  return null
}

let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })

describe('trade event toasts', () => {
  it('maps regime take-profit fills to a success toast carrying the event message', () => {
    expect(tradeEventToToast({ type: 'body_tp_filled', exchange: 'coinbase', message: '0.001 BTC @ $60000, PnL=$4.20' }))
      .toEqual({ type: 'success', title: 'Take-Profit Filled', message: '0.001 BTC @ $60000, PnL=$4.20' })
  })

  it('toasts regime entries, take-profits and fund lifecycle, but not informational checks', () => {
    for (const type of ['buy_filled', 'body_tp_filled', 'tp_filled', 'fund_closed', 'fund_draining', 'fund_reactivated', 'error']) {
      expect(TOAST_TRADE_EVENT_TYPES.has(type)).toBe(true)
    }
    expect(TOAST_TRADE_EVENT_TYPES.has('price_check')).toBe(false)
    expect([...TOAST_TRADE_EVENT_TYPES].sort())
      .toEqual(['body_tp_filled', 'buy_filled', 'error', 'fund_closed', 'fund_draining', 'fund_reactivated', 'tp_filled'])
  })

  it('produces one toast for a take-profit event', () => {
    const addToast = vi.fn()
    render(<Listener addToast={addToast} />)
    act(() => { socket.emit('trade:event', { type: 'body_tp_filled', exchange: 'coinbase', pair: 'BTC-USDC', message: 'TP message' }) })
    expect(addToast).toHaveBeenCalledTimes(1)
    expect(addToast).toHaveBeenCalledWith({ type: 'success', title: 'Take-Profit Filled', message: 'TP message' })
  })

  it('delivers trade events without rendering the listener again', () => {
    const onEvent = vi.fn()
    const onRender = vi.fn()
    function Subscriber() {
      useTradeEvents(onEvent)
      onRender()
      return null
    }

    const { unmount } = render(<Subscriber />)
    const events = [{ type: 'price_check' }, { type: 'buy_filled' }]
    act(() => {
      for (const event of events) socket.emit('trade:event', event)
    })
    expect(onEvent.mock.calls).toEqual(events.map(event => [event]))
    expect(onRender).toHaveBeenCalledTimes(1)

    unmount()
    socket.emit('trade:event', events[0])
    expect(onEvent).toHaveBeenCalledTimes(2)
  })

  it('keeps every event that arrives in the same tick', () => {
    const addToast = vi.fn()
    render(<Listener addToast={addToast} />)
    act(() => {
      socket.emit('trade:event', { type: 'buy_filled', exchange: 'coinbase', pair: 'BTC-USDC', message: 'first buy' })
      socket.emit('trade:event', { type: 'buy_filled', exchange: 'coinbase', pair: 'BTC-USDC', message: 'second buy' })
    })
    expect(addToast.mock.calls.map(([toast]) => toast.message)).toEqual(['first buy', 'second buy'])
  })
})
