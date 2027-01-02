import React, { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { DurationInput, FormFieldset, FormInput, FormSelect } from '../src/components/ui/FormControls'
import NumberInput, { INVALID_NUMBER_MESSAGE } from '../src/components/ui/NumberInput'
import StatusAlert from '../src/components/ui/StatusAlert'
import AddFundModal from '../src/components/AddFundModal'
import Providers from '../src/components/ai/Providers'
import KeysConfig from '../src/components/KeysConfig'
import NotificationsConfig from '../src/components/NotificationsConfig'
import BackupRestore from '../src/components/BackupRestore'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import ArbitrageDashboard from '../src/components/arbitrage/Dashboard'
import OperatorLogin from '../src/components/OperatorLogin'
import GatewayAccess from '../src/components/GatewayAccess'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import ContractScreenshot from '../src/components/updown/ContractScreenshot'
import PositionTracker from '../src/components/updown/PositionTracker'
import LadderPanel from '../src/components/regime/LadderPanel'
import { BrowserRouter } from '../src/lib/router'
import { errorFieldMap } from '../src/utils/regimeCardState.mjs'
import { renderWithToasts } from './renderWithToasts'
import { renderFundConfig } from './fixtures/renderFundConfig'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'

describe('FormControls and NumberInput error wiring', () => {
  it('links error and hint via aria-describedby and sets aria-invalid on FormInput and FormSelect', () => {
    render(
      <>
        <FormInput
          id="pair-input"
          label="Pair"
          hint="Use BASE-QUOTE format."
          error="Pair is required."
          value=""
          onChange={() => {}}
        />
        <FormSelect
          id="mode-select"
          label="Mode"
          hint="Choose execution mode."
          error="Mode is unsupported."
          value="reactive"
          onChange={() => {}}
          options={[{ value: 'reactive', label: 'Reactive' }]}
        />
      </>,
    )

    const input = screen.getByLabelText('Pair')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe('pair-input-hint pair-input-error')
    expect(document.getElementById('pair-input-error')?.textContent).toBe('Pair is required.')

    const select = screen.getByLabelText('Mode')
    expect(select.getAttribute('aria-invalid')).toBe('true')
    expect(select.getAttribute('aria-describedby')).toBe('mode-select-hint mode-select-error')
    expect(document.getElementById('mode-select-error')?.textContent).toBe('Mode is unsupported.')
  })

  it('surfaces inline error text via aria-describedby for unreadable numeric drafts in NumberInput, FormInput, and DurationInput', () => {
    function Harness() {
      const [standalone, setStandalone] = useState(10)
      const [formNum, setFormNum] = useState(25)
      const [duration, setDuration] = useState(60000)
      return (
        <>
          <NumberInput id="standalone-num" type="text" inputMode="decimal" aria-label="Standalone" value={standalone} onChange={setStandalone} />
          <FormInput id="form-num" label="Amount" type="number" hint="Positive number." value={formNum} onChange={setFormNum} />
          <DurationInput id="dur-num" label="Cooldown" hint="Wait period." value={duration} onChange={setDuration} />
        </>
      )
    }

    render(<Harness />)

    const standalone = screen.getByLabelText('Standalone')
    fireEvent.change(standalone, { target: { value: '0,5' } })
    expect(standalone.getAttribute('aria-invalid')).toBe('true')
    expect(standalone.getAttribute('aria-describedby')).toBe('standalone-num-error')
    expect(document.getElementById('standalone-num-error')?.textContent).toBe(INVALID_NUMBER_MESSAGE)
    fireEvent.blur(standalone)
    expect(standalone.getAttribute('aria-invalid')).toBeNull()
    expect(document.getElementById('standalone-num-error')).toBeNull()

    const formNum = screen.getByLabelText('Amount')
    fireEvent.change(formNum, { target: { value: '12abc' } })
    expect(formNum.getAttribute('aria-invalid')).toBe('true')
    expect(formNum.getAttribute('aria-describedby')).toBe('form-num-hint form-num-error')
    expect(document.getElementById('form-num-error')?.textContent).toBe(INVALID_NUMBER_MESSAGE)

    const dur = screen.getByLabelText('Cooldown')
    fireEvent.change(dur, { target: { value: '0,5' } })
    expect(dur.getAttribute('aria-invalid')).toBe('true')
    expect(dur.getAttribute('aria-describedby')).toBe('dur-num-hint dur-num-error')
    expect(document.getElementById('dur-num-error')?.textContent).toBe(INVALID_NUMBER_MESSAGE)
  })
})

describe('FormFieldset primitive', () => {
  it('renders semantic fieldset and legend with min-w-0', () => {
    render(
      <FormFieldset variant="card" legend="Accumulation" className="bg-green-900/15 border-green-800/30">
        <FormInput label="Size" value="1" onChange={() => {}} />
      </FormFieldset>,
    )
    const group = screen.getByRole('group', { name: 'Accumulation' })
    expect(group.tagName).toBe('FIELDSET')
    expect(group.className).toContain('min-w-0')
    expect(group.className).toContain('[&>*:not(legend)]:clear-both')
    const legend = group.querySelector('legend')
    expect(legend?.textContent).toBe('Accumulation')
    expect(legend?.className).toContain('float-left')
    expect(legend?.className).toContain('w-full')
    expect(within(group).getByLabelText('Size')).toBeTruthy()
  })

  it('omits w-full and float-left when legendClassName is sr-only while keeping fieldset semantics', () => {
    render(
      <>
        <FormFieldset legend="Aggressiveness presets" legendClassName="sr-only">
          <FormInput label="Preset" value="moderate" onChange={() => {}} />
        </FormFieldset>
        <FormFieldset variant="card" legend="Hidden card legend" legendClassName="sr-only">
          <FormInput label="Threshold" value="5" onChange={() => {}} />
        </FormFieldset>
      </>,
    )
    for (const name of ['Aggressiveness presets', 'Hidden card legend']) {
      const group = screen.getByRole('group', { name })
      expect(group.tagName).toBe('FIELDSET')
      const legend = group.querySelector('legend')
      expect(legend?.textContent).toBe(name)
      const tokens = legend?.className.trim().split(/\s+/) ?? []
      expect(tokens).toContain('sr-only')
      expect(tokens).not.toContain('w-full')
      expect(tokens).not.toContain('float-left')
    }
  })
})

describe('StatusAlert primitive', () => {
  it('uses role="alert" for error and warning and role="status" for success and info', () => {
    render(
      <>
        <StatusAlert tone="error">Error banner</StatusAlert>
        <StatusAlert tone="warning">Warning banner</StatusAlert>
        <StatusAlert tone="success">Success banner</StatusAlert>
        <StatusAlert tone="info">Info banner</StatusAlert>
      </>,
    )
    const alerts = screen.getAllByRole('alert')
    expect(alerts.map(el => el.textContent)).toEqual(['Error banner', 'Warning banner'])
    const statuses = screen.getAllByRole('status')
    expect(statuses.map(el => el.textContent)).toEqual(['Success banner', 'Info banner'])
  })

  it('stacks banner actions below text on small viewports and aligns inline at sm+', () => {
    render(
      <StatusAlert tone="error" action={<button type="button" className="whitespace-nowrap">Technical details</button>}>
        <p>Scheduled backups are failing</p>
      </StatusAlert>,
    )
    const alert = screen.getByRole('alert')
    expect(alert.className).toContain('flex-col')
    expect(alert.className).toContain('sm:flex-row')
    expect(alert.querySelector('div.min-w-0')).toBeTruthy()
  })

  it('toggles technicalDetails with aria-expanded and aria-controls and omits the toggle when falsy', () => {
    const { rerender } = render(
      <StatusAlert tone="error" technicalDetails="Coinbase API 401: Unauthorized">
        <p>Connection failed</p>
      </StatusAlert>,
    )
    const alert = screen.getByRole('alert')
    const toggle = within(alert).getByRole('button', { name: 'Technical details' })
    const controlsId = toggle.getAttribute('aria-controls')
    expect(controlsId).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(controlsId)).toBeNull()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toBe('Hide technical details')
    const panel = document.getElementById(controlsId)
    expect(panel).toBeTruthy()
    expect(panel?.textContent).toBe('Coinbase API 401: Unauthorized')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe('Technical details')
    expect(document.getElementById(controlsId)).toBeNull()

    rerender(
      <StatusAlert tone="error" technicalDetails={null}>
        <p>Connection failed</p>
      </StatusAlert>,
    )
    expect(within(alert).queryByRole('button', { name: /technical details/i })).toBeNull()
  })

  it('auto-collapses technicalDetails when technicalDetailsResetKey changes and composes cleanly with action', () => {
    const onRetry = vi.fn()
    const firstResult = { id: 1, error: 'IPC request timeout' }
    const secondResult = { id: 2, error: 'Coinbase API 503: Unavailable' }

    const { rerender } = render(
      <StatusAlert
        tone="error"
        action={<button type="button" onClick={onRetry}>Retry</button>}
        technicalDetails={firstResult.error}
        technicalDetailsResetKey={firstResult}
      >
        <p>Request failed</p>
      </StatusAlert>,
    )

    const alert = screen.getByRole('alert')
    const retryButton = within(alert).getByRole('button', { name: 'Retry' })
    const toggle = within(alert).getByRole('button', { name: 'Technical details' })

    fireEvent.click(retryButton)
    expect(onRetry).toHaveBeenCalledTimes(1)

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(alert.textContent).toContain('IPC request timeout')

    rerender(
      <StatusAlert
        tone="error"
        action={<button type="button" onClick={onRetry}>Retry</button>}
        technicalDetails={secondResult.error}
        technicalDetailsResetKey={secondResult}
      >
        <p>Request failed</p>
      </StatusAlert>,
    )

    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe('Technical details')
    expect(alert.textContent).not.toContain('Coinbase API 503: Unavailable')
  })
})

describe('ConfigEditor error mapping and MacroRegimeCard fieldsets', () => {
  it('maps server validation errors across all editable REGIME_FIELDS', () => {
    const errors = errorFieldMap([
      'regime.baseSizeUsdc must be greater than 0',
      'regime.momentumMult must be between 0.1 and 5',
    ])
    expect(errors).toEqual({
      baseSizeUsdc: 'Base Size must be greater than 0',
      momentumMult: 'Momentum Mult must be between 0.1 and 5',
    })
  })

  it('binds rejected save errors to RegimeField controls and groups macro regime cards in fieldsets', async () => {
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => (
      options.method === 'PUT'
        ? jsonReply({ errors: ['regime.baseSizeUsdc must be greater than 0', 'regime.momentumMult must be between 0.1 and 5'] }, 400)
        : Response.json({ presets: {} })
    ))
    await renderFundConfig(renderWithToasts, { productId: 'BTC-USD', regime: { macroEnabled: true } })

    fireEvent.click(screen.getByRole('tab', { name: /Automation/ }))
    const macroCard = screen.getByText('Macro Regime (Multi-Timeframe)').closest('details')
    if (!macroCard.open) fireEvent.click(macroCard.querySelector('summary'))

    for (const legend of [
      'Accumulation (buying dips harder)',
      'Markup (uptrend — reduce exposure)',
      'Decline (capitulation — conservative)',
    ]) {
      const group = screen.getByRole('group', { name: legend })
      expect(group.tagName).toBe('FIELDSET')
      expect(group.className).toContain('min-w-0')
      expect(within(group).getByLabelText('Size')).toBeTruthy()
      expect(within(group).getByLabelText('TP')).toBeTruthy()
      expect(within(group).getByLabelText('Offset')).toBeTruthy()
    }

    fireEvent.click(screen.getByRole('tab', { name: /Core Strategy/ }))
    fireEvent.change(screen.getByLabelText('Base Size (USD)'), { target: { value: '25' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))

    await waitFor(() => {
      expect(screen.getByLabelText('Base Size (USD)').getAttribute('aria-invalid')).toBe('true')
    })
    const baseSize = screen.getByLabelText('Base Size (USD)')
    const baseErrorId = `${baseSize.id}-error`
    expect(baseSize.getAttribute('aria-describedby')).toContain(baseErrorId)
    expect(document.getElementById(baseErrorId)?.textContent).toBe('Base Size must be greater than 0')

    fireEvent.click(screen.getByRole('tab', { name: /Engine & Health/ }))
    const momentum = screen.getByLabelText('Momentum Mult')
    expect(momentum.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(`${momentum.id}-error`)?.textContent).toBe('Momentum Mult must be between 0.1 and 5')

    // Editing a field clears its server error.
    fireEvent.click(screen.getByRole('tab', { name: /Core Strategy/ }))
    fireEvent.change(baseSize, { target: { value: '100' } })
    expect(baseSize.getAttribute('aria-invalid')).toBeNull()
    expect(document.getElementById(baseErrorId)).toBeNull()
  })

  it('validates RegimeField bounds inline without clamping and disables Save while keeping Discard enabled', async () => {
    const putCalls = []
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => {
      if (options.method === 'PUT') {
        putCalls.push(options)
        return Response.json({ success: true })
      }
      return Response.json({ presets: {} })
    })
    await renderFundConfig(renderWithToasts, {
      productId: 'BTC-USD',
      regime: { celestialHierarchyEnabled: true, mergeProximityScale: 1 },
    })

    fireEvent.click(screen.getByRole('tab', { name: /Engine & Health/ }))
    const mergeInput = screen.getByLabelText('Merge Proximity Scale')
    fireEvent.change(mergeInput, { target: { value: '0.1' } })

    expect(mergeInput.value).toBe('0.1')
    expect(mergeInput.getAttribute('aria-invalid')).toBe('true')
    const errorEl = document.getElementById(`${mergeInput.id}-error`)
    expect(errorEl?.textContent).toBe('Enter a number from 0.25 to 3.')
    expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /Discard/ }).disabled).toBe(false)
    expect(putCalls).toHaveLength(0)

    fireEvent.blur(mergeInput)
    fireEvent.click(screen.getByRole('button', { name: /Discard/ }))
    expect(mergeInput.value).toBe('1')
    expect(mergeInput.getAttribute('aria-invalid')).toBeNull()
  })

  it('ignores untouched legacy out-of-range regime fields so unrelated edits can still save', async () => {
    const putBodies = []
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => {
      if (options.method === 'PUT') {
        putBodies.push(JSON.parse(options.body))
        return Response.json({ success: true, applied: true })
      }
      return Response.json({ presets: {} })
    })
    await renderFundConfig(renderWithToasts, {
      productId: 'BTC-USD',
      regime: { cautionTpMult: 0.1, maxOpenOrders: 5 },
    })

    const cautionTp = screen.getByLabelText('Caution TP Multiplier')
    expect(cautionTp.getAttribute('aria-invalid')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: /Engine & Health/ }))
    fireEvent.change(screen.getByLabelText('Max Open Orders'), { target: { value: '7' } })
    const saveButton = screen.getByRole('button', { name: /Save Configuration/ })
    expect(saveButton.disabled).toBe(false)
    fireEvent.click(saveButton)

    await waitFor(() => expect(putBodies).toEqual([{ regime: { maxOpenOrders: 7 } }]))
  })
})

describe('Arbitrage Dashboard venue fieldsets', () => {
  it('groups each venue toggle and taker fee inside a fieldset with a legend', async () => {
    fakeRealtime({ shared: true })
    mockApi({
      'GET /api/arbitrage/status': {
        success: true, running: true, enabled: true, pollCount: 1, lastPollAt: new Date().toISOString(),
        referenceFx: { enabled: false },
        venues: [
          { id: 'coinbase', label: 'Coinbase', enabled: true, takerFeeBps: 60, ok: true },
          { id: 'kraken', label: 'Kraken', enabled: true, takerFeeBps: 40, ok: true },
        ],
        config: {
          enabled: true, pollIntervalMs: 60000, notionalUsd: 1000, alertMinNetBps: 50,
          minAlertNotionalUsd: 500, dislocationAlertBps: 300, confirmPolls: 2, closeAfterPolls: 3,
          venues: {
            coinbase: { enabled: true, takerFeeBps: 60 },
            kraken: { enabled: true, takerFeeBps: 40 },
          },
        },
      },
      'GET /api/arbitrage/snapshot': { success: true, venues: {} },
      'GET /api/arbitrage/alerts?limit=500': { success: true, items: [] },
    })
    renderWithToasts(<ArbitrageDashboard />)
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))

    const coinbaseGroup = await screen.findByRole('group', { name: 'Coinbase' })
    expect(coinbaseGroup.tagName).toBe('FIELDSET')
    expect(within(coinbaseGroup).getByLabelText('Taker fee (bps)').value).toBe('60')

    const krakenGroup = screen.getByRole('group', { name: 'Kraken' })
    expect(krakenGroup.tagName).toBe('FIELDSET')
    expect(within(krakenGroup).getByLabelText('Taker fee (bps)').value).toBe('40')
  })
})

describe('ManualTrades visible Start Date label, recovery input error, and StatusAlert', () => {
  it('associates a visible Start Date label via htmlFor and renders scan errors as role="alert" without moving focus', async () => {
    mockApi({
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': { success: true, trades: [] },
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC': Response.json({ error: 'Exchange rate limited' }, { status: 503 }),
    })
    await act(async () => { renderWithToasts(<ManualTrades pair="BTC-USDC" />) })
    fireEvent.click(screen.getByRole('button', { name: /Manual Trades/ }))

    const dateInput = screen.getByLabelText('Start Date')
    expect(dateInput.type).toBe('date')
    const labelEl = document.querySelector(`label[for="${dateInput.id}"]`)
    expect(labelEl?.textContent).toBe('Start Date')

    fireEvent.change(dateInput, { target: { value: '2026-09-01' } })
    const fetchBtn = screen.getByRole('button', { name: 'Fetch' })
    dateInput.focus()
    fireEvent.click(fetchBtn)

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Exchange rate limited')
    expect(document.activeElement).toBe(dateInput)
  })

  it('binds recovery error to recovery FormInput via aria-invalid and aria-describedby', async () => {
    mockApi({
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': {
        success: true,
        trades: [{
          id: 'trade-9',
          tradeType: 'sell_first',
          status: 'buy_cancelled',
          sellOrderId: 'sell-1',
          sellPrice: 100000,
          sellSize: 0.002,
          buyOrderId: 'buy-1',
          buyPrice: 95000,
          buySize: 0,
          recoveryAttempts: [{ orderId: 'buy-1', outcome: 'cancelled', filledSize: 0 }],
          lastCheck: null,
          note: '',
        }],
      },
      'POST /api/coinbase/regime/manual-trade/trade-9/retry?pair=BTC-USDC': {
        success: false,
        error: 'Limit price must be below market',
      },
    })
    await act(async () => { renderWithToasts(<ManualTrades pair="BTC-USDC" />) })
    fireEvent.click(screen.getByRole('button', { name: /^Retry recovery/ }))
    const priceInput = screen.getByLabelText('Recovery Buy Limit Price (USDC)')
    fireEvent.change(priceInput, { target: { value: '99999' } })
    fireEvent.click(screen.getByRole('button', { name: 'Place Recovery Buy' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Limit price must be below market')
    expect(priceInput.getAttribute('aria-invalid')).toBe('true')
    expect(priceInput.getAttribute('aria-describedby')).toBe('recovery-trade-9-error')
    expect(alert.id).toBe('recovery-trade-9-error')
  })
})

describe('StatusAlert adoption across dynamic feedback banners', () => {
  it('renders AddFundModal error banner with role="alert" without stealing focus', async () => {
    mockApi({
      'GET /api/coinbase/keys': { configured: true },
      'GET /api/presets/aggressiveness': { presets: { moderate: { kFactor: 0.65, minIntervalMs: 120000 } } },
      'POST /api/coinbase/funds': Response.json({ error: 'Fund already exists' }, { status: 409 }),
    })
    render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onClose={vi.fn()} onCreated={vi.fn()} />)
    const submitButton = screen.getByRole('button', { name: 'Create Fund' })
    await waitFor(() => expect(submitButton.disabled).toBe(false))
    const pairInput = screen.getByLabelText('Pair')
    pairInput.focus()
    fireEvent.click(submitButton)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Fund already exists')
    await waitFor(() => { expect(document.activeElement).toBe(pairInput) })
  })

  it('renders AI Providers test results with role="status" on success and role="alert" on failure', async () => {
    let succeed = true
    mockApi({
      'GET /api/providers': { providers: [{ id: 'p1', name: 'Local LLM', type: 'api', enabled: true, endpoint: 'http://localhost:11434/v1' }], activeProvider: 'p1' },
      'POST /api/providers/p1/test': () => succeed
        ? Response.json({ success: true, version: '1.2' })
        : Response.json({ success: false, error: 'Connection refused' }),
    })
    renderWithToasts(<Providers />)
    const testBtn = await screen.findByRole('button', { name: 'Test Local LLM' })
    fireEvent.click(testBtn)
    const status = await screen.findByRole('status')
    expect(status.textContent).toContain('Available (1.2)')

    succeed = false
    fireEvent.click(testBtn)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Connection refused')
  })

  it('renders KeysConfig loadError banner with role="alert"', async () => {
    mockApi({
      'GET /api/coinbase/keys': Response.json({ error: 'Vault locked' }, { status: 500 }),
    })
    renderWithToasts(<KeysConfig exchange="coinbase" funds={[{ pair: 'BTC-USDC' }]} />)
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert')
      expect(alerts.some(el => el.textContent.includes('Failed to load keys'))).toBe(true)
    })
  })

  it('renders NotificationsConfig refresh warning banner with role="alert" and event groups as fieldsets', async () => {
    fakeRealtime({ shared: true })
    let fail = false
    mockApi({
      'GET /api/notifications/config': () => fail
        ? Response.json({ error: 'Gateway restarting' }, { status: 503 })
        : Response.json({
          enabled: true,
          telegram: { botToken: '••••', chatId: '123' },
          events: {},
          rateLimitMs: 5000,
          dailySummaryHour: 8,
          quietHours: { enabled: false, start: 23, end: 7 },
        }),
      'GET /api/notifications/stats': {},
    })
    await act(async () => { renderWithToasts(<NotificationsConfig />) })
    const criticalGroup = screen.getByRole('group', { name: /Critical events/ })
    expect(criticalGroup.tagName).toBe('FIELDSET')

    fail = true
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Settings may be out of date')
    expect(within(alert).getByRole('button', { name: 'Refresh' })).toBeTruthy()
  })

  it('renders BackupRestore refresh warning banner with role="alert"', async () => {
    fakeRealtime({ shared: true })
    let fail = false
    mockApi({
      'GET /api/backups': () => fail
        ? new Response(null, { status: 503 })
        : Response.json({
          backups: [],
          config: { enabled: true, intervalMs: 3600000, maxBackups: 10, fundStateIntervalMs: 3600000, fundStateMaxBackups: 10 },
          status: { running: false },
          fundStateSnapshots: [],
        }),
      'POST /api/backups': Response.json({ filename: 'backup-1.zip', size: 1024, createdAt: new Date().toISOString() }),
    })
    await act(async () => { renderWithToasts(<BackupRestore />) })
    fail = true
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create Full Archive' })) })
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert')
      const banner = alerts.find(el => el.textContent.includes('Backup list may be out of date'))
      expect(banner).toBeTruthy()
      expect(within(banner).getByRole('button', { name: 'Refresh' })).toBeTruthy()
    })
  })
})

describe('Standardized form labels, inline errors, and fieldsets', () => {
  it('binds OperatorLogin mismatch and 401 errors to FormInput controls and clears on edit', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ required: true, authenticated: false, bootstrapRequired: true }))
    mockApi(['GET /api/auth/session', 'PUT /api/auth/password'], fetchMock)
    const { unmount } = render(<OperatorLogin><p>App</p></OperatorLogin>)

    const newPwd = await screen.findByLabelText('New password (min 8 characters)')
    const confirmPwd = screen.getByLabelText('Confirm password')
    fireEvent.change(newPwd, { target: { value: 'password123' } })
    fireEvent.change(confirmPwd, { target: { value: 'different123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create operator password' }))

    expect(confirmPwd.getAttribute('aria-invalid')).toBe('true')
    expect(confirmPwd.getAttribute('aria-describedby')).toBe('operator-password-confirm-error')
    expect(screen.getByRole('alert').textContent).toBe('Password and confirmation do not match.')

    fireEvent.change(confirmPwd, { target: { value: 'password123' } })
    expect(confirmPwd.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    unmount()

    const loginFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ required: true, authenticated: false }))
      .mockResolvedValueOnce(Response.json({ error: 'Wrong password' }, { status: 401 }))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], loginFetch)
    render(<OperatorLogin><p>App</p></OperatorLogin>)

    const pwd = await screen.findByLabelText('Password')
    fireEvent.change(pwd, { target: { value: 'bad-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toBe('Wrong password')
    expect(pwd.getAttribute('aria-invalid')).toBe('true')
    expect(pwd.getAttribute('aria-describedby')).toBe('operator-password-error')

    fireEvent.change(pwd, { target: { value: 'new-attempt' } })
    expect(pwd.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('binds GatewayAccess password mismatch and 401 rejection to FormInput controls and clears on edit', async () => {
    mockApi({
      'PUT /api/auth/password': Response.json({ error: 'Current password is incorrect' }, { status: 401 }),
    })
    renderWithToasts(<BrowserRouter><GatewayAccess /></BrowserRouter>)

    const current = screen.getByLabelText('Current password')
    const next = screen.getByLabelText('New password (min 8 characters)')
    const confirm = screen.getByLabelText('Confirm')

    fireEvent.change(current, { target: { value: 'old-secret' } })
    fireEvent.change(next, { target: { value: 'new-secret' } })
    fireEvent.change(confirm, { target: { value: 'mismatch-1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    expect(confirm.getAttribute('aria-invalid')).toBe('true')
    expect(confirm.getAttribute('aria-describedby')).toBe('confirm-password-error')
    expect(screen.getByRole('alert').textContent).toBe('Password and confirmation do not match')

    fireEvent.change(confirm, { target: { value: 'new-secret' } })
    expect(confirm.getAttribute('aria-invalid')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Current password is incorrect')
    expect(current.getAttribute('aria-invalid')).toBe('true')
    expect(current.getAttribute('aria-describedby')).toBe('current-password-error')

    fireEvent.change(current, { target: { value: 'fixed-secret' } })
    expect(current.getAttribute('aria-invalid')).toBeNull()
  })

  it('sends GatewayAccess 403 rejection to a toast rather than the currentPassword inline error', async () => {
    mockApi({
      'PUT /api/auth/password': Response.json({ error: 'Cross-origin request rejected' }, { status: 403 }),
    })
    renderWithToasts(<BrowserRouter><GatewayAccess /></BrowserRouter>)

    const current = screen.getByLabelText('Current password')
    fireEvent.change(current, { target: { value: 'old-secret' } })
    fireEvent.change(screen.getByLabelText('New password (min 8 characters)'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('Confirm'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Cross-origin request rejected')
    expect(current.getAttribute('aria-invalid')).toBeNull()
    expect(document.getElementById('current-password-error')).toBeNull()
  })

  it('binds PositionTracker validation errors to entry-price and contracts FormInputs and clears on edit', () => {
    render(<PositionTracker initialPosition={null} currentPrice={100000} priceFresh />)
    const entry = screen.getByLabelText('Entry Price ($)')
    const contracts = screen.getByLabelText('Contracts (0.01 BTC each)')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(entry.getAttribute('aria-invalid')).toBe('true')
    expect(entry.getAttribute('aria-describedby')).toBe('entry-price-error')
    expect(document.getElementById('entry-price-error')?.getAttribute('role')).toBe('alert')

    fireEvent.change(entry, { target: { value: '97500' } })
    expect(entry.getAttribute('aria-invalid')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(contracts.getAttribute('aria-invalid')).toBe('true')
    expect(contracts.getAttribute('aria-describedby')).toBe('contracts-error')
    expect(document.getElementById('contracts-error')?.getAttribute('role')).toBe('alert')

    fireEvent.change(contracts, { target: { value: '2' } })
    expect(contracts.getAttribute('aria-invalid')).toBeNull()
  })

  it('renders visible htmlFor labels on Sentinel feed and filter controls and inline Poll Interval error', async () => {
    mockApi({
      'GET /api/sentinel/status': {
        running: true,
        config: {
          enabled: true,
          feeds: [],
          pollIntervalMs: 300_000,
          maxAlerts: 200,
          aiClassification: { enabled: true, maxPerHour: 10 },
          keywords: { critical: [], warning: [], info: [] },
        },
      },
      'GET /api/sentinel/alerts?limit=50': { items: [] },
    })
    renderWithToasts(<SentinelDashboard />)
    const filterControl = await screen.findByLabelText('Alert filter')
    expect(filterControl.id).toBeTruthy()
    expect(document.querySelector(`label[for="${filterControl.id}"]`)?.textContent).toBe('Alert filter')

    fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
    await screen.findByRole('heading', { name: 'Sentinel Settings' })

    for (const labelText of ['Feed name', 'RSS feed URL']) {
      const control = screen.getByLabelText(labelText)
      expect(control.id).toBeTruthy()
      const label = document.querySelector(`label[for="${control.id}"]`)
      expect(label?.textContent).toBe(labelText)
    }

    const pollInput = screen.getByLabelText('Poll Interval')
    fireEvent.change(pollInput, { target: { value: '0.5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }))

    expect(pollInput.getAttribute('aria-invalid')).toBe('true')
    expect(pollInput.getAttribute('aria-describedby')).toContain(`${pollInput.id}-error`)
    expect(document.getElementById(`${pollInput.id}-error`)?.getAttribute('role')).toBe('alert')

    fireEvent.change(pollInput, { target: { value: '5' } })
    expect(pollInput.getAttribute('aria-invalid')).toBeNull()
  })

  it('renders persistent visible labels on ContractScreenshot AI Provider and AI Model selects', async () => {
    mockApi({
      'GET /api/updown/providers': {
        providers: [{ id: 'p1', name: 'OpenAI', models: ['gpt-4o'], defaultModel: 'gpt-4o' }],
      },
    })
    const rootRef = { current: null }
    render(<ContractScreenshot rootRef={rootRef} saving={false} onApply={vi.fn()} />)
    await screen.findByRole('option', { name: 'OpenAI' })

    for (const labelText of ['AI Provider', 'AI Model']) {
      const select = screen.getByLabelText(labelText)
      expect(select.tagName).toBe('SELECT')
      expect(select.id).toBeTruthy()
      const label = document.querySelector(`label[for="${select.id}"]`)
      expect(label?.textContent).toBe(labelText)
    }
  })

  it('wraps LadderPanel and ConfigEditor settings in FormFieldset with legends and inline LadderPanel errors', async () => {
    mockApi({
      'GET /api/coinbase/regime/preview-ladder?pair=BTC-USD': { success: true, preview: { levels: [], levelCount: 0 } },
    })
    const { unmount } = render(
      <LadderPanel
        quoteCurrency="USD"
        config={{ ladderMaxAthDropPct: 80, ladderSpacingMode: 'sqrt', ladderSizeMode: 'fibonacci', ladderMinSpacingPct: 0.5, maxCycleBuys: 10 }}
        status={{ isRunning: true, entryMode: 'ladder', config: { entryMode: 'ladder' } }}
        exchange="coinbase"
        pairQuery="?pair=BTC-USD"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
    const ladderGroup = screen.getByRole('group', { name: 'Ladder Settings' })
    expect(ladderGroup.tagName).toBe('FIELDSET')
    expect(ladderGroup.querySelector('legend')?.textContent).toBe('Ladder Settings')
    expect(ladderGroup.className).not.toContain('grid')

    const athDrop = within(ladderGroup).getByLabelText('ATH Drop %')
    fireEvent.change(athDrop, { target: { value: '0' } })
    expect(athDrop.getAttribute('aria-invalid')).toBe('true')
    expect(athDrop.getAttribute('aria-describedby')).toContain(`${athDrop.id}-error`)
    expect(document.getElementById(`${athDrop.id}-error`)?.getAttribute('role')).toBe('alert')

    fireEvent.change(athDrop, { target: { value: '75' } })
    expect(athDrop.getAttribute('aria-invalid')).toBeNull()
    unmount()

    mockApi({ 'GET /api/presets/aggressiveness': { presets: {} } })
    await renderFundConfig(renderWithToasts, { productId: 'BTC-USD', regime: {} })
    const regimeGroup = screen.getByRole('group', { name: 'Regime engine settings' })
    expect(regimeGroup.tagName).toBe('FIELDSET')
    const regimeLegend = regimeGroup.querySelector('legend')
    expect(regimeLegend?.textContent).toBe('Regime engine settings')
    expect(regimeLegend?.className.trim().split(/\s+/)).toEqual(['sr-only'])
    expect(regimeGroup.className).not.toContain('grid')

    const presetGroup = screen.getByRole('group', { name: 'Aggressiveness presets' })
    const presetLegend = presetGroup.querySelector('legend')
    expect(presetLegend?.className.trim().split(/\s+/)).toEqual(['sr-only'])

    const cardGrids = [...regimeGroup.querySelectorAll('div.grid')].filter(el => el.className.includes('sm:grid-cols-2'))
    expect(cardGrids.length).toBeGreaterThanOrEqual(4)
    for (const grid of cardGrids) {
      const tokens = grid.className.trim().split(/\s+/)
      expect(tokens).toContain('grid-cols-1')
      expect(tokens).toContain('sm:grid-cols-2')
      expect(tokens).not.toContain('grid-cols-2')
    }

    const autoSwitchCheckbox = within(regimeGroup).getByLabelText('Auto-Switch on Vol')
    const autoSwitchWrapper = autoSwitchCheckbox.closest('.sm\\:pt-5')
    expect(autoSwitchWrapper).toBeTruthy()
    expect(autoSwitchWrapper?.className.trim().split(/\s+/)).not.toContain('pt-5')
  })
})
