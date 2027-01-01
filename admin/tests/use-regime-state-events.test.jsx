import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import useRegimeStateEvents from '../src/hooks/useRegimeStateEvents'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

function Probe(props) {
  useRegimeStateEvents(props)
  return null
}

afterEach(() => { vi.restoreAllMocks() })

async function mount(props = {}) {
  const realtime = fakeRealtime({ shared: true })
  const onState = vi.fn()
  const onReconcile = vi.fn()
  const view = render(<Probe {...props} onState={onState} onReconcile={onReconcile} />)
  await act(async () => {})
  expect(onReconcile).not.toHaveBeenCalled()
  return { realtime, view, onState, onReconcile }
}

function setVisibility(state) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

function expectNoListeners() {
  const client = getRealtimeClient()
  expect(client.listeners('regime:state')).toHaveLength(0)
  expect(client.listeners('engine:up')).toHaveLength(0)
  expect(client.listeners('connect')).toHaveLength(0)
  expect(client.listeners('disconnect')).toHaveLength(0)
}

it('reconciles on focus by default, defers and coalesces hidden reconnects, and cleans up on unmount', async () => {
  const { realtime, view, onState, onReconcile } = await mount()

  realtime.emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC', isRunning: true })
  expect(onState).toHaveBeenCalledOnce()

  // Clean focus while connected reconciles by default.
  setVisibility('hidden')
  setVisibility('visible')
  expect(onReconcile).toHaveBeenCalledTimes(1)

  // Multiple disconnects/reconnects while hidden coalesce into one catch-up on visible.
  setVisibility('hidden')
  realtime.latest().fail()
  expect(getRealtimeClient().connected).toBe(false)
  realtime.reconnect()
  realtime.reconnect()
  expect(onReconcile).toHaveBeenCalledTimes(1)

  setVisibility('visible')
  expect(onReconcile).toHaveBeenCalledTimes(2)

  // Visible reconnect reconciles immediately.
  realtime.reconnect()
  expect(onReconcile).toHaveBeenCalledTimes(3)

  view.unmount()
  expectNoListeners()
})

it('skips clean focus switches when reconcileOnFocus is false, while still catching up on hidden reconnect or disconnect', async () => {
  const { realtime, view, onReconcile } = await mount({ reconcileOnFocus: false })

  // Clean focus while connected does not reconcile.
  setVisibility('hidden')
  setVisibility('visible')
  expect(onReconcile).not.toHaveBeenCalled()

  // Hidden reconnect defers until visible, then runs once.
  setVisibility('hidden')
  realtime.reconnect()
  realtime.reconnect()
  expect(onReconcile).not.toHaveBeenCalled()

  setVisibility('visible')
  expect(onReconcile).toHaveBeenCalledTimes(1)

  // Subsequent clean focus while connected is skipped again.
  setVisibility('hidden')
  setVisibility('visible')
  expect(onReconcile).toHaveBeenCalledTimes(1)

  // Returning to visible while still disconnected reconciles.
  setVisibility('hidden')
  realtime.latest().fail()
  expect(getRealtimeClient().connected).toBe(false)
  setVisibility('visible')
  expect(onReconcile).toHaveBeenCalledTimes(2)

  view.unmount()
  expectNoListeners()
})

it('reconciles when the gateway reaches an engine, deferring while hidden', async () => {
  const { realtime, view, onReconcile } = await mount({ reconcileOnFocus: false })

  realtime.emit('engine:up', { exchange: 'coinbase' })
  expect(onReconcile).toHaveBeenCalledTimes(1)

  setVisibility('hidden')
  realtime.emit('engine:up', { exchange: 'coinbase' })
  expect(onReconcile).toHaveBeenCalledTimes(1)
  setVisibility('visible')
  expect(onReconcile).toHaveBeenCalledTimes(2)

  view.unmount()
  expectNoListeners()
})
