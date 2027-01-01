import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import { apiGet, apiPost } from '../src/utils/apiClient'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))
vi.mock('../src/utils/apiClient', () => ({ apiGet: vi.fn(), apiPost: vi.fn() }))

// Fixture alerts are detected now unless a test sets detectedAt, since the banner only counts recent alerts.
const alerts = (items) => ({
  ok: true,
  data: { items: items.map(item => ({ detectedAt: new Date().toISOString(), ...item })), total: items.length, limit: 500, offset: 0 },
})
const status = (criticalAlerts, warningAlerts) => ({ ok: true, data: { criticalAlerts, warningAlerts } })

// Newest first, matching the order the alerts endpoint returns.
const newerWarnings = Array.from({ length: 9 }, (_, i) => ({ id: `w${i}`, title: `Warning ${i}`, severity: 'warning' }))

afterEach(() => { vi.clearAllMocks() })

it('shows a critical alert in red with its title and the full count when warnings are newer', async () => {
  const items = [
    ...newerWarnings,
    { id: 'c1', title: 'Emergency rate cut', severity: 'critical' },
  ]
  apiGet.mockImplementation(async (url) => url.endsWith('/status') ? status(1, 9) : alerts(items))

  render(<AlertBanner />)
  const link = await screen.findByRole('link', { name: /View details/ })
  const banner = link.parentElement

  expect(banner.className).toContain('bg-red-900/90')
  expect(banner.className).not.toContain('bg-yellow-900/90')
  expect(link.textContent).toContain('ALERT')
  expect(link.textContent).toContain('Emergency rate cut')
  expect(link.textContent).toContain('(+9 more)')
})

it('shows a yellow WARNING with the newest warning title when no critical alert is active', async () => {
  apiGet.mockImplementation(async (url) => url.endsWith('/status') ? status(0, 3) : alerts([
    { id: 'w1', title: 'Newest warning', severity: 'warning' },
    { id: 'w2', title: 'Older warning', severity: 'warning' },
    { id: 'w3', title: 'Oldest warning', severity: 'warning' },
  ]))

  render(<AlertBanner />)
  const link = await screen.findByRole('link', { name: /View details/ })
  const banner = link.parentElement

  expect(banner.className).toContain('bg-yellow-900/90')
  expect(link.textContent).toContain('WARNING')
  expect(link.textContent).toContain('Newest warning')
  expect(link.textContent).toContain('(+2 more)')
})

it('shows no banner when the status read fails with no known alerts', async () => {
  apiGet.mockResolvedValue({ ok: false })
  render(<AlertBanner />)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(screen.queryByText(/Active alert details unavailable/)).toBeNull()
  expect(screen.queryByRole('link', { name: /View details/ })).toBeNull()
})

it('dismisses every active alert with one request, labelled with the count', async () => {
  let dismissed = false
  apiGet.mockImplementation(async (url) => url.endsWith('/status')
    ? status(0, dismissed ? 0 : 2)
    : alerts(dismissed ? [] : [{ id: 'w1', title: 'First warning', severity: 'warning' }, { id: 'w2', title: 'Second warning', severity: 'warning' }]))
  apiPost.mockImplementation(async () => { dismissed = true; return { ok: true, data: { dismissed: 2 } } })
  render(<AlertBanner />)
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all (2)' }))
  // Wait for the reload to clear the alerts, not just for the button to change to "Dismissing...".
  await waitFor(() => expect(screen.queryAllByText(/First warning/)).toHaveLength(0))
  expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull()
  expect(apiPost).toHaveBeenCalledTimes(1)
  expect(apiPost).toHaveBeenCalledWith('/api/sentinel/dismiss-all', { scope: 'active-banner' })
})

it('sends one Dismiss all while busy, then moves focus to the main content as the banner leaves', async () => {
  let dismissed = false
  let finish
  apiGet.mockImplementation(async (url) => url.endsWith('/status')
    ? status(0, dismissed ? 0 : 1)
    : alerts(dismissed ? [] : [{ id: 'w1', title: 'First warning', severity: 'warning' }]))
  apiPost.mockImplementation(() => {
    const { promise, resolve } = Promise.withResolvers()
    finish = () => { dismissed = true; resolve({ ok: true, data: { dismissed: 1 } }) }
    return promise
  })
  render(<><main id="main-content" tabIndex={-1} /><AlertBanner /></>)
  const button = await screen.findByRole('button', { name: 'Dismiss all (1)' })
  button.focus()
  fireEvent.click(button)
  fireEvent.click(button)
  expect(button.disabled).toBe(false)
  expect(button.getAttribute('aria-disabled')).toBe('true')
  expect(document.activeElement).toBe(button)
  expect(apiPost).toHaveBeenCalledTimes(1)

  finish()
  await waitFor(() => expect(screen.queryAllByText(/First warning/)).toHaveLength(0))
  expect(document.activeElement).toBe(screen.getByRole('main'))
})

it('counts only alerts detected within the last 48 hours', async () => {
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()
  apiGet.mockImplementation(async (url) => url.endsWith('/status') ? status(0, 2) : alerts([
    { id: 'old', title: 'Stale warning', severity: 'warning', detectedAt: old },
    { id: 'fresh', title: 'Fresh warning', severity: 'warning' },
  ]))

  render(<AlertBanner />)
  const link = await screen.findByRole('link', { name: /View details/ })

  expect(link.textContent).toContain('Fresh warning')
  expect(link.textContent).not.toContain('Stale warning')
  expect(link.textContent).not.toContain('more')
})
