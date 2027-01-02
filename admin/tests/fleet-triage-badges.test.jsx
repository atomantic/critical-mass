import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, within } from '@testing-library/react'
import { buildActiveTriageBadges, buildUnavailableBadge } from '../src/utils/fleetTriageBadges.mjs'
import { FleetTriageBadges, FleetUnavailableBadge } from '../src/components/FleetTriageBadges'
import { STATUS_BADGE_TONES } from '../src/components/ui/statusBadgeTones.mjs'

vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a>,
}))

afterEach(() => {
  cleanup()
})

describe('fleetTriageBadges descriptors', () => {
  it('builds unavailable descriptors for offline, retrying, blocked, and non-actionable starting states', () => {
    const offline = buildUnavailableBadge({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      statusUnavailable: true,
      startup: null,
    })
    expect(offline).toEqual({
      key: 'unavailable',
      label: 'Status unavailable',
      tone: 'warning',
      to: '/coinbase/BTC-USDC/logs',
      title: 'Open Engine Logs',
      ariaLabel: 'Status unavailable — Open Engine Logs',
      role: undefined,
    })

    const starting = buildUnavailableBadge({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      statusUnavailable: true,
      startup: { state: 'starting' },
    })
    expect(starting).toEqual({
      key: 'unavailable',
      label: 'Starting',
      tone: 'info',
      to: undefined,
      title: undefined,
      ariaLabel: undefined,
      role: 'status',
    })

    const retrying = buildUnavailableBadge({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      statusUnavailable: true,
      startup: { state: 'retrying' },
    })
    expect(retrying).toEqual({
      key: 'unavailable',
      label: 'Start failed, retrying',
      tone: 'warning',
      to: '/coinbase/BTC-USDC/logs',
      title: 'Open Engine Logs',
      ariaLabel: 'Start failed, retrying — Open Engine Logs',
      role: undefined,
    })

    const blocked = buildUnavailableBadge({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      statusUnavailable: true,
      startup: { state: 'blocked' },
    })
    expect(blocked).toEqual({
      key: 'unavailable',
      label: 'Start blocked',
      tone: 'closed',
      to: '/coinbase/BTC-USDC/logs',
      title: 'Open Engine Logs',
      ariaLabel: 'Start blocked — Open Engine Logs',
      role: undefined,
    })
  })

  it('handles missing optional fields and non-actionable fallbacks in buildUnavailableBadge', () => {
    expect(buildUnavailableBadge()).toEqual({
      key: 'unavailable',
      label: 'Status unavailable',
      tone: 'warning',
      to: undefined,
      title: undefined,
      ariaLabel: undefined,
      role: 'status',
    })

    expect(buildUnavailableBadge({ startup: { state: 'unknown' } })).toEqual({
      key: 'unavailable',
      label: 'Status unavailable',
      tone: 'stopped',
      to: undefined,
      title: undefined,
      ariaLabel: undefined,
      role: 'status',
    })
  })

  it('builds active triage descriptors for health, regime, optional stale, entryBlock, and ledgerGap in order', () => {
    const card = {
      exchange: 'cryptocom',
      pair: 'SOL_USD',
      healthMode: 'SAFE',
      regimeMode: 'TREND',
      stale: true,
      entryBlock: 'capital cap',
      hasLedgerGap: true,
    }

    const withStale = buildActiveTriageBadges(card, { includeStale: true })
    expect(withStale.map((b) => b.key)).toEqual(['health', 'regime', 'stale', 'entryBlock', 'ledgerGap'])
    expect(withStale).toEqual([
      {
        key: 'health',
        label: 'Safe mode',
        tone: 'degraded',
        to: '/cryptocom/SOL_USD/logs',
        title: 'Open Engine Logs',
        ariaLabel: 'Safe mode — Open Engine Logs',
      },
      {
        key: 'regime',
        label: 'Trend',
        tone: 'trend',
      },
      {
        key: 'stale',
        label: 'Status stale',
        tone: 'stale',
      },
      {
        key: 'entryBlock',
        label: 'Buys blocked: capital cap',
        tone: 'warning',
        to: '/cryptocom/SOL_USD/config?tab=risk',
        title: 'Open Risk & Safety settings',
        ariaLabel: 'Buys blocked: capital cap — Open Risk & Safety settings',
      },
      {
        key: 'ledgerGap',
        label: 'Ledger gap',
        tone: 'warning',
        to: '/cryptocom/SOL_USD?reconcile=1',
        title: 'Open ledger reconciliation',
        ariaLabel: 'Ledger gap — Open ledger reconciliation',
      },
    ])

    const withoutStale = buildActiveTriageBadges(card)
    expect(withoutStale.map((b) => b.key)).toEqual(['health', 'regime', 'entryBlock', 'ledgerGap'])
  })

  it('handles missing optional fields and unknown modes in buildActiveTriageBadges', () => {
    expect(buildActiveTriageBadges()).toEqual([])

    const healthyOnly = buildActiveTriageBadges({
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      healthMode: 'ACTIVE',
    })
    expect(healthyOnly).toEqual([
      {
        key: 'health',
        label: 'Active',
        tone: 'healthy',
        to: undefined,
        title: undefined,
        ariaLabel: undefined,
      },
    ])

    const unknownModes = buildActiveTriageBadges({
      healthMode: 'CUSTOM_HEALTH',
      regimeMode: 'CUSTOM_REGIME',
    })
    expect(unknownModes).toEqual([
      {
        key: 'health',
        label: 'CUSTOM_HEALTH',
        tone: 'muted',
        to: undefined,
        title: undefined,
        ariaLabel: undefined,
      },
      {
        key: 'regime',
        label: 'CUSTOM_REGIME',
        tone: 'muted',
      },
    ])
  })
})

describe('FleetUnavailableBadge and FleetTriageBadges components', () => {
  it('renders identical labels, tones, links, tooltips, and ARIA attributes across compact table mode and default card mode', () => {
    const card = {
      exchange: 'coinbase',
      pair: 'BTC-USDC',
      healthMode: 'AUTH_DENIED',
      regimeMode: 'CAUTION',
      stale: true,
      entryBlock: 'capital cap',
      hasLedgerGap: true,
    }

    const { container } = render(
      <div>
        <div data-testid="table-badges">
          <FleetTriageBadges card={card} size="compact" includeStale />
        </div>
        <div data-testid="card-badges">
          <FleetTriageBadges card={card} />
        </div>
      </div>,
    )

    const tableRegion = within(container.querySelector('[data-testid="table-badges"]'))
    const cardRegion = within(container.querySelector('[data-testid="card-badges"]'))

    // Table mode includes Status stale between regime and entryBlock; card mode omits it.
    expect(tableRegion.getByText('Status stale')).toBeTruthy()
    expect(cardRegion.queryByText('Status stale')).toBeNull()

    const tableChildren = Array.from(container.querySelector('[data-testid="table-badges"]').children)
    const cardChildren = Array.from(container.querySelector('[data-testid="card-badges"]').children)
    expect(tableChildren.map((el) => el.textContent.replace('→', '').trim())).toEqual([
      'API access denied',
      'Caution',
      'Status stale',
      'Buys blocked: capital cap',
      'Ledger gap',
    ])
    expect(cardChildren.map((el) => el.textContent.replace('→', '').trim())).toEqual([
      'API access denied',
      'Caution',
      'Buys blocked: capital cap',
      'Ledger gap',
    ])

    // Compare each shared badge across compact and default modes.
    const sharedLabels = [
      { label: 'API access denied', tone: 'closed', href: '/keys/coinbase', title: 'Open Exchange Keys', ariaLabel: 'API access denied — Open Exchange Keys' },
      { label: 'Caution', tone: 'caution', href: null, title: null, ariaLabel: null },
      { label: 'Buys blocked: capital cap', tone: 'warning', href: '/coinbase/BTC-USDC/config?tab=risk', title: 'Open Risk & Safety settings', ariaLabel: 'Buys blocked: capital cap — Open Risk & Safety settings' },
      { label: 'Ledger gap', tone: 'warning', href: '/coinbase/BTC-USDC?reconcile=1', title: 'Open ledger reconciliation', ariaLabel: 'Ledger gap — Open ledger reconciliation' },
    ]

    for (const expected of sharedLabels) {
      const tableEl = tableRegion.getByText(expected.label).closest('a, span')
      const cardEl = cardRegion.getByText(expected.label).closest('a, span')

      for (const token of STATUS_BADGE_TONES[expected.tone].soft.split(' ')) {
        expect(tableEl.className).toContain(token)
        expect(cardEl.className).toContain(token)
      }
      expect(tableEl.className).toContain('px-1.5')
      expect(cardEl.className).toContain('px-2')

      expect(tableEl.getAttribute('href')).toBe(expected.href)
      expect(cardEl.getAttribute('href')).toBe(expected.href)
      expect(tableEl.getAttribute('title')).toBe(expected.title)
      expect(cardEl.getAttribute('title')).toBe(expected.title)
      expect(tableEl.getAttribute('aria-label')).toBe(expected.ariaLabel)
      expect(cardEl.getAttribute('aria-label')).toBe(expected.ariaLabel)
    }
  })

  it('renders FleetUnavailableBadge as an interactive link when actionable and role="status" when non-actionable', () => {
    const offlineCard = {
      exchange: 'cryptocom',
      pair: 'CRO_USD',
      statusUnavailable: true,
      startup: null,
    }
    const startingCard = {
      exchange: 'cryptocom',
      pair: 'CRO_USD',
      statusUnavailable: true,
      startup: { state: 'starting' },
    }

    const { container } = render(
      <div>
        <div data-testid="table-offline">
          <FleetUnavailableBadge card={offlineCard} className="whitespace-nowrap" />
        </div>
        <div data-testid="card-offline">
          <FleetUnavailableBadge card={offlineCard} className="whitespace-nowrap shrink-0" />
        </div>
        <div data-testid="starting">
          <FleetUnavailableBadge card={startingCard} className="whitespace-nowrap" />
        </div>
      </div>,
    )

    const tableOffline = within(container.querySelector('[data-testid="table-offline"]')).getByRole('link', {
      name: 'Status unavailable — Open Engine Logs',
    })
    const cardOffline = within(container.querySelector('[data-testid="card-offline"]')).getByRole('link', {
      name: 'Status unavailable — Open Engine Logs',
    })

    expect(tableOffline.getAttribute('href')).toBe('/cryptocom/CRO_USD/logs')
    expect(cardOffline.getAttribute('href')).toBe('/cryptocom/CRO_USD/logs')
    expect(tableOffline.getAttribute('title')).toBe('Open Engine Logs')
    expect(cardOffline.getAttribute('title')).toBe('Open Engine Logs')
    expect(tableOffline.getAttribute('role')).toBeNull()
    expect(cardOffline.getAttribute('role')).toBeNull()
    expect(tableOffline.className).toContain('rounded-full')
    expect(tableOffline.className).toContain('whitespace-nowrap')
    expect(tableOffline.className).not.toContain('shrink-0')
    expect(cardOffline.className).toContain('whitespace-nowrap')
    expect(cardOffline.className).toContain('shrink-0')

    const startingEl = within(container.querySelector('[data-testid="starting"]')).getByRole('status')
    expect(startingEl.tagName).toBe('SPAN')
    expect(startingEl.textContent).toBe('Starting')
    expect(startingEl.getAttribute('href')).toBeNull()
    for (const token of STATUS_BADGE_TONES.info.soft.split(' ')) {
      expect(startingEl.className).toContain(token)
    }
  })
})
