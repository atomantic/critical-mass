import React, { useRef } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import useCanvasActive, { CANVAS_MOUNT_MARGIN } from '../src/hooks/useCanvasActive'

let observers
let visibility

class MockIO {
  constructor(cb, options) { this.cb = cb; this.options = options; this.disconnected = false; observers.push(this) }
  observe() {}
  disconnect() { this.disconnected = true }
  fire(isIntersecting) { this.cb([{ isIntersecting }]) }
}

// The viewport observer has no margin; the mount observer reaches past it.
const viewObserver = () => observers.find(o => !o.options?.rootMargin)
const nearObserver = () => observers.find(o => o.options?.rootMargin)

function Probe({ out }) {
  const ref = useRef(null)
  Object.assign(out, useCanvasActive(ref))
  return <div ref={ref} />
}

beforeEach(() => {
  observers = []
  visibility = 'visible'
  vi.stubGlobal('IntersectionObserver', MockIO)
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
})

const setVisibility = (v) => act(() => { visibility = v; document.dispatchEvent(new Event('visibilitychange')) })

it('is inactive and unmounted until the element nears or intersects the viewport', () => {
  const out = {}
  render(<Probe out={out} />)
  expect(nearObserver().options.rootMargin).toBe(CANVAS_MOUNT_MARGIN)
  expect(out.active).toBe(false)
  expect(out.nearView).toBe(false)
  act(() => nearObserver().fire(true))
  expect(out.active).toBe(false)
  expect(out.nearView).toBe(true)
  act(() => viewObserver().fire(true))
  expect(out.active).toBe(true)
  expect(out.nearView).toBe(true)
})

it('counts an element in view as near even before the mount observer reports', () => {
  const out = {}
  render(<Probe out={out} />)
  act(() => viewObserver().fire(true))
  expect(out.nearView).toBe(true)
})

it('stops rendering just off screen and releases the canvas once scrolled far away', () => {
  const out = {}
  render(<Probe out={out} />)
  act(() => { nearObserver().fire(true); viewObserver().fire(true) })
  act(() => viewObserver().fire(false))
  expect(out.active).toBe(false)
  expect(out.nearView).toBe(true)
  act(() => nearObserver().fire(false))
  expect(out.nearView).toBe(false)
  act(() => { nearObserver().fire(true); viewObserver().fire(true) })
  expect(out.active).toBe(true)
  expect(out.nearView).toBe(true)
})

it('goes inactive when the tab is hidden and resumes when visible', () => {
  const out = {}
  render(<Probe out={out} />)
  act(() => viewObserver().fire(true))
  setVisibility('hidden')
  expect(out.active).toBe(false)
  setVisibility('visible')
  expect(out.active).toBe(true)
})

it('disconnects both observers on unmount', () => {
  const out = {}
  const { unmount } = render(<Probe out={out} />)
  unmount()
  expect(observers).toHaveLength(2)
  expect(observers.every(o => o.disconnected)).toBe(true)
})

it('falls back to visibility-only tracking without IntersectionObserver', () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  const out = {}
  render(<Probe out={out} />)
  expect(out.active).toBe(true)
  expect(out.nearView).toBe(true)
  setVisibility('hidden')
  expect(out.active).toBe(false)
})
