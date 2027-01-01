import React, { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import FleetComparisonTable from '../src/components/FleetComparisonTable'
import CurrentRegimeCard from '../src/components/regime/CurrentRegimeCard'
import MacroRegimePanel from '../src/components/regime/MacroRegimePanel'
import NotificationsConfig from '../src/components/NotificationsConfig'
import GatewayAccess from '../src/components/GatewayAccess'
import KeysConfig from '../src/components/KeysConfig'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import { jsonReply, mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a>,
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const expectStatusBadge = (el, { tagName = 'SPAN' } = {}) => {
  expect(el.tagName).toBe(tagName)
  expect(el.className).toContain('border')
  expect(el.className).toContain('forced-colors:border-[CanvasText]')
}

describe('StatusBadge standardization across admin views', () => {
  it('renders all FleetComparisonTable status indicators with StatusBadge', () => {
    const cards = [
      {
        key: 'coinbase:BTC-USDC',
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        quoteCurrency: 'USDC',
        isRunning: true,
        healthMode: 'SAFE',
        regimeMode: 'CAUTION',
        stale: true,
        entryBlock: 'capital cap',
        hasLedgerGap: true,
        totalCostBasis: 1000,
        totalAssetQty: 0.01,
        lastPrice: 100000,
        unrealizedPnL: 25,
        realizedPnL: 50,
        totalReturn: 75,
        estimatedApy: 12.5,
        projectionReady: true,
        cyclesCompleted: 5,
      },
      {
        key: 'cryptocom:CRO_USD',
        exchange: 'cryptocom',
        pair: 'CRO_USD',
        quoteCurrency: 'USD',
        statusUnavailable: true,
      },
    ]

    render(
      <FleetComparisonTable
        cards={cards}
        sortField="pair"
        sortDir="asc"
        onColumnSort={() => {}}
        onRetryFund={() => {}}
        onRetryAll={() => {}}
      />,
    )

    for (const label of ['Running', 'Caution', 'Status stale']) {
      expectStatusBadge(screen.getByText(label))
    }
    for (const label of [
      'Safe mode',
      'Buys blocked: capital cap',
      'Ledger gap',
      'Status unavailable',
    ]) {
      expectStatusBadge(screen.getByText(label), { tagName: 'A' })
    }
  })

  it('renders CurrentRegimeCard and MacroRegimePanel badges with StatusBadge', () => {
    const { unmount } = render(
      <CurrentRegimeCard
        regime={{ mode: 'HARVEST' }}
        healthMode="ACTIVE"
        macroEnabled
        macro={{ mode: 'ACCUMULATION', score: 42 }}
        aggressiveness={{ recommendation: { level: 'moderate' } }}
      />,
    )

    expectStatusBadge(screen.getByText('Active'))
    expectStatusBadge(screen.getByText('Accumulation'))
    expectStatusBadge(screen.getByText('🤖 Moderate'))
    unmount()

    render(
      <MacroRegimePanel
        config={{ macroEnabled: true }}
        macro={{ mode: 'DECLINE', score: -30, stale: true }}
        quoteCurrency="USD"
      />,
    )

    expectStatusBadge(screen.getByText('Decline (-30)'))
    expectStatusBadge(screen.getByRole('status'))
  })

  it('renders Sentinel degraded/unavailable feed status with StatusBadge and shows inline Force Poll hint', async () => {
    mockApi(['GET /api/sentinel/alerts?limit=50', 'GET /api/sentinel/status'], async (url) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: false,
          feedState: 'unavailable',
          failedFeeds: 2,
          enabledFeeds: 2,
          config: {
            enabled: false,
            feeds: [{ name: 'Feed A', url: 'https://a.example/rss', enabled: true }],
            pollIntervalMs: 300_000,
            maxAlerts: 200,
            aiClassification: { enabled: false, maxPerHour: 10 },
            keywords: { critical: [], warning: [], info: [] },
          },
        })
      }
      return jsonReply({ items: [] })
    })

    renderWithToasts(<SentinelDashboard />)

    expectStatusBadge(await screen.findByText('Feeds unavailable: 2/2 failed'))
    const forcePoll = screen.getByRole('button', { name: 'Force Poll' })
    expect(forcePoll.disabled).toBe(true)
    const hintId = forcePoll.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    expect(document.getElementById(hintId)?.textContent).toBe('Enable the service first')
  })
})

describe('Inline prerequisite hints, width constraints, and security bullets', () => {
  it('shows inline prerequisite hint for disabled Send Test and constrains Bot Token and Chat ID in NotificationsConfig', async () => {
    mockApi({
      'GET /api/notifications/config': {
        enabled: false,
        telegram: { botToken: '', chatId: '' },
        events: {},
        rateLimitMs: 5000,
        dailySummaryHour: 20,
        quietHours: { enabled: false, start: 23, end: 7 },
      },
      'GET /api/notifications/stats': { sent: 0, errors: 0, queueDepth: 0, isRunning: false, lastSentAt: null },
    })

    await act(async () => { renderWithToasts(<NotificationsConfig />) })

    const sendTest = screen.getByRole('button', { name: 'Send Test' })
    expect(sendTest.disabled).toBe(true)
    const hintId = sendTest.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    expect(document.getElementById(hintId)?.textContent).toBe('Enter Bot Token and Chat ID to test')

    expect(screen.getByLabelText('Bot Token').closest('.max-w-md')).toBeTruthy()
    expect(screen.getByLabelText('Chat ID').closest('.max-w-md')).toBeTruthy()
  })

  it('constrains the GatewayAccess password form to max-w-md', () => {
    mockApi([], vi.fn())
    renderWithToasts(<GatewayAccess />)
    const form = screen.getByLabelText('Current password').closest('form')
    expect(form?.className).toContain('max-w-md')
  })

  it('shows inline hints for disabled Test Connection and Save Keys and renders Security Note as bullets in KeysConfig', async () => {
    mockApi(['GET /api/gemini/keys'], async () => jsonReply({ configured: false, fields: {} }))

    renderWithToasts(<KeysConfig exchange="gemini" funds={[]} />)

    const testBtn = await screen.findByRole('button', { name: 'Test Connection' })
    expect(testBtn.disabled).toBe(true)
    expect(screen.getByText('Enter API credentials above to test connection.')).toBeTruthy()

    const listItems = screen.getAllByRole('listitem')
    expect(listItems.map(li => li.textContent)).toEqual([
      expect.stringContaining('Coinbase:'),
      expect.stringContaining('Gemini:'),
      expect.stringContaining('Crypto.com:'),
    ])

    fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'account-only' } })
    expect(screen.getByText('Enter all required credential fields to test new keys.')).toBeTruthy()
    const saveBtn = screen.getByRole('button', { name: 'Save Keys' })
    expect(saveBtn.disabled).toBe(true)
    expect(screen.getByText('Enter all required credential fields to save keys.')).toBeTruthy()
  })
})

describe('TpEditDialog inline validation and Enter key guards', () => {
  function Harness({ initial, busy = false, onSubmit = vi.fn() }) {
    const [tp, setTp] = useState(initial)
    return <TpEditDialog tp={tp} setTp={setTp} busy={busy} onSubmit={onSubmit} />
  }

  it('preserves positive finite percentage targets while showing inline validation and blocking Enter when invalid or busy', () => {
    const onSubmit = vi.fn()
    const { rerender } = render(
      <Harness initial={{ bodyLabel: 'abcd', mode: 'pct', inputValue: '2', priceValue: '102', avgPrice: 100 }} onSubmit={onSubmit} />,
    )

    const input = screen.getByLabelText('Take-profit % above avg cost')
    const submitBtn = screen.getByRole('button', { name: 'Set TP%' })

    expect(input.getAttribute('min')).toBe('0')
    expect(input.getAttribute('max')).toBeNull()
    expect(input.getAttribute('step')).toBe('any')

    for (const invalidValue of ['0', '-5', '']) {
      fireEvent.change(input, { target: { value: invalidValue } })
      expect(submitBtn.disabled).toBe(true)
      expect(input.getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByText('Enter a percentage greater than 0.')).toBeTruthy()
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(onSubmit).not.toHaveBeenCalled()
    }

    fireEvent.change(input, { target: { value: '0.005' } })
    expect(submitBtn.disabled).toBe(false)
    expect(input.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByText('Enter a percentage greater than 0.')).toBeNull()

    fireEvent.change(input, { target: { value: '75' } })
    expect(submitBtn.disabled).toBe(false)
    expect(screen.getByText('= $175.00')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('pct')

    rerender(
      <Harness initial={{ bodyLabel: 'abcd', mode: 'pct', inputValue: '75', priceValue: '175', avgPrice: 100 }} busy onSubmit={onSubmit} />,
    )
    fireEvent.keyDown(within(screen.getByRole('dialog')).getByLabelText('Take-profit % above avg cost'), { key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('shows inline validation and blocks Enter in limit price mode when at or below avg cost or busy', () => {
    const onSubmit = vi.fn()
    const { rerender } = render(
      <Harness initial={{ bodyLabel: 'abcd', mode: 'price', inputValue: '2', priceValue: '100', avgPrice: 100 }} onSubmit={onSubmit} />,
    )

    const input = screen.getByLabelText('Limit sell price (USD)')
    const submitBtn = screen.getByRole('button', { name: 'Set Price' })

    expect(submitBtn.disabled).toBe(true)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('Enter a price above average cost ($100.00).')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '105' } })
    expect(submitBtn.disabled).toBe(false)
    expect(screen.queryByText(/Enter a price above average cost/)).toBeNull()

    rerender(
      <Harness initial={{ bodyLabel: 'abcd', mode: 'price', inputValue: '5', priceValue: '105', avgPrice: 100 }} busy onSubmit={onSubmit} />,
    )
    fireEvent.keyDown(within(screen.getByRole('dialog')).getByLabelText('Limit sell price (USD)'), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })
})
