import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import { apiGet } from '../src/utils/apiClient'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))
vi.mock('../src/utils/apiClient', () => ({ apiGet: vi.fn() }))

const alerts = (items) => ({ ok: true, data: { items, total: items.length, limit: 500, offset: 0 } })
const status = (criticalAlerts, warningAlerts) => ({ ok: true, data: { criticalAlerts, warningAlerts } })

// Newest first, matching the order the alerts endpoint returns.
const newerWarnings = Array.from({ length: 9 }, (_, i) => ({ id: `w${i}`, title: `Warning ${i}`, severity: 'warning' }))

afterEach(() => { cleanup(); vi.clearAllMocks() })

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
