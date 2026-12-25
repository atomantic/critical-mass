import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))
vi.mock('../src/utils/apiClient', () => ({
  apiPost: vi.fn(),
  apiGet: vi.fn(async (url) => url.endsWith('/status')
    ? { ok: true, data: { criticalAlerts: 1, warningAlerts: 0 } }
    : { ok: true, data: { items: [{ id: 'a1', title: 'Feed down', severity: 'critical', detectedAt: new Date().toISOString() }], total: 1, limit: 500, offset: 0 } }),
}))


it('keeps a zero-height slot before and after alerts arrive and pins the banner to the bottom edge, below toasts', async () => {
  render(<AlertBanner />)
  const slot = screen.getByTestId('alert-banner-slot')
  expect(slot.className).toContain('h-0')

  await screen.findByRole('link', { name: /View details/ })
  const banner = screen.getByRole('link', { name: /View details/ }).parentElement
  expect(banner.className).toContain('fixed')
  expect(banner.className).toContain('bottom-0')
  expect(banner.className).not.toContain('top-0')
  // Below the toast stack (z-50) so transient toasts stay readable.
  expect(banner.className).toContain('z-40')
  expect(banner.className).not.toContain('focus-visible:outline-hidden')
  expect(banner.className).not.toContain('focus-visible:ring-')
  expect(screen.getByTestId('alert-banner-slot').className).toContain('h-0')
})

it('reserves bottom padding on body and syncs --alert-banner-height on mount, resize, and unmount', async () => {
  document.body.style.paddingBottom = ''
  document.documentElement.style.removeProperty('--alert-banner-height')
  let resizeCallback
  const disconnect = vi.fn()
  const originalResizeObserver = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor(cb) { resizeCallback = cb }
    observe() {}
    disconnect() { disconnect() }
  }
  try {
    const { unmount } = render(<AlertBanner />)
    await screen.findByRole('link', { name: /View details/ })
    const banner = screen.getByRole('link', { name: /View details/ }).parentElement
    expect(document.body.style.paddingBottom).toBe('40px')
    expect(document.documentElement.style.getPropertyValue('--alert-banner-height')).toBe('40px')

    Object.defineProperty(banner, 'offsetHeight', { configurable: true, value: 64 })
    resizeCallback?.()
    expect(document.body.style.paddingBottom).toBe('64px')
    expect(document.documentElement.style.getPropertyValue('--alert-banner-height')).toBe('64px')

    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
    expect(document.body.style.paddingBottom).toBe('')
    expect(document.documentElement.style.getPropertyValue('--alert-banner-height')).toBe('')
  } finally {
    globalThis.ResizeObserver = originalResizeObserver
  }
})
