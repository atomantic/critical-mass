import React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import { describe, expect, it, vi } from 'vitest'
import ConfigEditor from '../src/components/ConfigEditor'
import CapitalAdjust from '../src/components/regime/CapitalAdjust'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import LongTermBiasPanel from '../src/components/regime/LongTermBiasPanel'
import { CONFIG_FIELD_LABELS, humanizeConfigError } from '../src/utils/configSaveError.mjs'
import { REGIME_DEFAULTS } from '../../shared/regime-fields.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { deferred } from './fixtures/deferred'

vi.mock('../src/components/regime/RegimeHelp', () => ({ ConfigTooltip: () => null }))
vi.mock('../src/components/regime/LongTermBiasDetails', () => ({ default: () => null }))
const response = (status, body) => jsonReply(body, status)
const config = { productId: 'BTC-USD', regime: { enabled: false, ladderMaxAthDropPct: 80 } }
const stubSave = (status, body) => mockApi([
  'GET /api/presets/aggressiveness',
  'PUT /api/coinbase/config',
], async (url, options = {}) => options.method ? response(status, body) : response(200, { presets: {} }))

describe('config save response handling', () => {
  it.each([
    ['minIntervalMs', 'maxIntervalMs', 'Min Interval', 'Max Interval'],
    ['sizeAbsoluteMinBase', 'sizeAbsoluteMaxBase', 'Min Base Size', 'Max Base Size'],
    ['sizeMinCycleBuys', 'sizeMaxCycleBuys', 'Min Auto Cycle Buys', 'Max Auto Cycle Buys'],
    ['autoAggressivenessMinMult', 'autoAggressivenessMaxMult', 'Auto Aggressiveness Min Multiplier', 'Auto Aggressiveness Max Multiplier'],
  ])('humanizes both keys in %s must not exceed %s errors', (lower, upper, lowerLabel, upperLabel) => {
    expect(humanizeConfigError(`${lower} must not exceed ${upper}`)).toBe(`${lowerLabel} must not exceed ${upperLabel}`)
  })

  it('uses distinct Size Auto-Management labels that match the form', () => {
    expect(CONFIG_FIELD_LABELS).toMatchObject({
      maxCycleBuys: 'Max Cycle Buys',
      sizeAbsoluteMinBase: 'Min Base Size',
      sizeAbsoluteMaxBase: 'Max Base Size',
      sizeAutoCycleBuys: 'Auto-Adjust Max Cycle Buys',
      sizeMinCycleBuys: 'Min Auto Cycle Buys',
      sizeMaxCycleBuys: 'Max Auto Cycle Buys',
    })
    expect(CONFIG_FIELD_LABELS.sizeMaxCycleBuys).not.toBe(CONFIG_FIELD_LABELS.maxCycleBuys)
  })

  it('opens the available-capital editor from the keyboard with named actions and restores focus on close', () => {
    render(<CapitalAdjust apy={{ availableCapital: 500 }} exchange="coinbase" pairQuery="" />)
    const trigger = screen.getByRole('button', { name: /Available: \$500/ })
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger.type).toBe('button')
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Enter' })
    // Native button Enter activation dispatches click in the browser.
    fireEvent.click(trigger)
    const apply = screen.getByRole('button', { name: 'Apply capital adjustment' })
    const cancel = screen.getByRole('button', { name: 'Cancel capital adjustment' })
    expect(apply.querySelector('[aria-hidden="true"]').textContent).toBe('✓')
    expect(cancel.querySelector('[aria-hidden="true"]').textContent).toBe('✗')
    cancel.focus()
    fireEvent.click(cancel)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Available: \$500/ }))
  })

  it('restores available-capital trigger focus after Escape', () => {
    render(<CapitalAdjust apy={{ availableCapital: 500 }} exchange="coinbase" pairQuery="" />)
    const trigger = screen.getByRole('button', { name: /Available: \$500/ })
    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByLabelText('Available: $'), { key: 'Escape' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Available: \$500/ }))
  })

  it('keeps labelled header switches and the regime explanation through dirty, pending and reset states', async () => {
    let finishToggle
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], (url, options = {}) => options.method === 'PUT'
      ? new Promise(resolve => { finishToggle = () => resolve(response(200, { success: true, applied: true })) })
      : Promise.resolve(response(200, { presets: {} })))
    const onSave = vi.fn()
    const view = render(<ConfigEditor config={{ ...config, dryRun: false }} strategy="regime" onSave={onSave} />)
    const enabled = screen.getByRole('switch', { name: 'Enabled' })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    const hint = 'Shows the fund as Ready in the fund list. Does not start or stop trading; use Start / Stop in the fund header.'
    expect(document.getElementById(enabled.getAttribute('aria-describedby')).textContent).toBe(hint)

    fireEvent.change(screen.getByLabelText('Base Size (USD)'), { target: { value: '9' } })
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(dryRun)
    expect(enabled.disabled).toBe(true)
    expect(dryRun.disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Discard', exact: true }).disabled).toBe(true)
    expect(screen.getByText(hint)).toBeTruthy()
    expect(dryRun.getAttribute('aria-checked')).toBe('true')
    await act(async () => finishToggle())

    expect(enabled.disabled).toBe(false)
    expect(dryRun.disabled).toBe(false)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Base Size (USD)').value).toBe('9')
    // The parent refreshes the saved snapshot after a confirmed toggle.
    view.rerender(<ConfigEditor config={{ ...config, dryRun: true }} strategy="regime" onSave={onSave} />)
    fireEvent.blur(screen.getByLabelText('Base Size (USD)')) // a number field shows its typed text until blurred
    fireEvent.click(screen.getByRole('button', { name: 'Discard', exact: true }))
    expect(screen.getByLabelText('Base Size (USD)').value).toBe(String(REGIME_DEFAULTS.baseSizeUsdc))
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    expect(dryRun.getAttribute('aria-checked')).toBe('true')
  })

  it.each([
    ['regime', 'Saved settings are applied to the running engine immediately. Dry Run can be changed while the fund is stopped.'],
    ['dca', 'Changes take effect on the next run. The bot will not make additional trades this interval if it has already run.'],
  ])('tells %s funds when a saved change takes effect', (strategy, text) => {
    stubSave(200, {})
    render(<ConfigEditor config={{ ...config, intervalType: 'daily' }} strategy={strategy} />)
    expect(screen.getByText(text)).toBeTruthy()
  })

  it('shows the humanized Enabled rejection and restores the unsaved switch', async () => {
    stubSave(400, { errors: ['enabled: expected boolean'] })
    const onSave = vi.fn()
    render(<ConfigEditor config={config} strategy="regime" onSave={onSave} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }))
    await screen.findByText('Enabled: expected boolean')
    expect(screen.getByRole('switch', { name: 'Enabled' }).getAttribute('aria-checked')).toBe('false')
    expect(onSave).not.toHaveBeenCalled()
  })

  it('humanizes all joined full-save field errors and retains the draft', async () => {
    stubSave(400, { error: 'regime.ladderMaxAthDropPct must be between 10 and 95; minOrderSizeUsdc must be between 1 and 100; maxAssetExposure must be 0 (uncapped) or between 0.01 and 10.0; tpAbsoluteMin must be between 0.01 and 1.0' })
    render(<ConfigEditor config={config} strategy="regime" />)
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '999' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText('Max ATH Drop % must be between 10 and 95; Min Order Size must be between 1 and 100; Max Asset Exposure must be 0 (uncapped) or between 0.01 and 10.0; TP Absolute Min % must be between 0.01 and 1.0')
    expect(screen.getByLabelText('Min Order Size ($)').value).toBe('999')
  })

  it.each(['toggle', 'full save'])('keeps saved state and refreshes after persisted-not-applied %s', async (action) => {
    const saved = { ...config, regime: { ...config.regime, enabled: true } }
    stubSave(503, { persisted: true, applied: false, config: saved, error: 'engine unavailable' })
    const onSave = vi.fn()
    render(<ConfigEditor config={config} strategy="regime" onSave={onSave} />)
    if (action === 'full save') fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '12' } })
    fireEvent.click(action === 'toggle' ? screen.getByRole('switch', { name: 'Enabled' }) : screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText(/Restart the engine to apply it/)
    expect(screen.getByRole('switch', { name: 'Enabled' }).getAttribute('aria-checked')).toBe('true')
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('disables Dry Run on a running regime fund with a hint, and sends no write', () => {
    stubSave(200, { success: true, applied: true })
    render(<ConfigEditor config={{ ...config, dryRun: true }} strategy="regime" engineRunning />)
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    expect(dryRun.disabled).toBe(true)
    expect(screen.getByText('Stop the fund to change Dry Run.')).toBeTruthy()
    expect(dryRun.getAttribute('aria-describedby')).toBeTruthy()
    dryRun.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
    expect(screen.getByRole('switch', { name: 'Enabled' }).disabled).toBe(false)
  })

  it.each([
    ['a stopped regime fund', 'regime', false],
    ['a regime fund whose engine status is unknown', 'regime', null],
    ['a Simple DCA fund', 'dca', true],
  ])('keeps the Dry Run switch working on %s', async (_label, strategy, engineRunning) => {
    stubSave(200, { success: true, applied: true, config: { ...config, dryRun: false } })
    render(<ConfigEditor config={{ ...config, dryRun: true }} strategy={strategy} engineRunning={engineRunning} />)
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    expect(dryRun.disabled).toBe(false)
    expect(screen.queryByText('Stop the fund to change Dry Run.')).toBeNull()
    fireEvent.click(dryRun)
    await screen.findByText('Dry Run saved')
    expect(dryRun.getAttribute('aria-checked')).toBe('false')
  })

  it('shows the server refusal when Dry Run changes on a fund the server sees as running', async () => {
    stubSave(409, { success: false, error: 'Stop the fund before changing Dry Run. The mode is chosen when the engine starts.' })
    const onSave = vi.fn()
    render(<ConfigEditor config={{ ...config, dryRun: true }} strategy="regime" engineRunning={false} onSave={onSave} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Dry Run' }))
    await screen.findByText('Stop the fund before changing Dry Run. The mode is chosen when the engine starts.')
    expect(screen.getByRole('switch', { name: 'Dry Run' }).getAttribute('aria-checked')).toBe('true')
    expect(onSave).not.toHaveBeenCalled()
  })

  describe.each([
    ['regime', 'Dry Run'],
    ['regime', 'Enabled'],
    ['dca', 'Dry Run'],
    ['dca', 'Enabled'],
  ])('%s %s autosave preserves the draft', (strategy, toggle) => {
    it.each(['persisted-not-applied', 'success', 'empty success', 'unpersisted failure'])(
      'keeps unrelated edits and the next Save diff after %s', async outcome => {
        const initial = {
          ...config, dryRun: false, enabled: false, minOrderSize: 5,
          regime: { ...config.regime, minOrderSizeUsdc: 5 },
        }
        const regimeEnabled = strategy === 'regime' && toggle === 'Enabled'
        const field = toggle === 'Dry Run' ? 'dryRun' : 'enabled'
        const persisted = outcome !== 'unpersisted failure'
        const saved = regimeEnabled
          ? { ...initial, regime: { ...initial.regime, enabled: true } }
          : { ...initial, [field]: true }
        let writes = 0
        mockApi([
          'GET /api/presets/aggressiveness',
          'PUT /api/coinbase/config',
        ], async (url, options = {}) => {
          if (options.method !== 'PUT') return response(200, { presets: {} })
          writes += 1
          if (writes > 1) return response(400, { error: 'Save rejected for test' })
          if (outcome === 'persisted-not-applied') return response(503, { persisted: true, applied: false, config: saved })
          if (outcome === 'unpersisted failure') return response(400, { error: 'Toggle rejected for test' })
          return response(200, outcome === 'empty success' ? { success: true } : { success: true, applied: true, config: saved })
        })
        const onSave = vi.fn()
        const view = render(<ConfigEditor config={initial} strategy={strategy} onSave={onSave} />)
        // Product ID is read-only on a regime fund, so use another editable field there.
        const [editLabel, editValue] = strategy === 'regime' ? ['Base Size (USD)', '9'] : ['Product ID', 'ETH-USD']
        fireEvent.change(screen.getByLabelText(editLabel), { target: { value: editValue } })
        const orderLabel = strategy === 'regime' ? 'Min Order Size ($)' : 'Min Order (USD)'
        fireEvent.change(screen.getByLabelText(orderLabel), { target: { value: '17' } })
        // Blurring exposes the committed config value instead of FormInput's
        // focused text buffer, so the test detects a replaced draft.
        fireEvent.blur(screen.getByLabelText(orderLabel))
        fireEvent.click(screen.getByRole('switch', { name: toggle }))
        if (outcome === 'persisted-not-applied') await screen.findByText(/Restart the engine to apply it/)
        else await screen.findByText(persisted ? `${toggle} saved` : 'Toggle rejected for test')
        expect(onSave).toHaveBeenCalledTimes(persisted ? 1 : 0)
        // Model the parent refresh triggered by a confirmed autosave.
        if (persisted) view.rerender(<ConfigEditor config={saved} strategy={strategy} onSave={onSave} />)
        expect(screen.getByRole('switch', { name: toggle }).getAttribute('aria-checked')).toBe(String(persisted))
        expect(screen.getByLabelText(editLabel).value).toBe(editValue)
        expect(screen.getByLabelText(orderLabel).value).toBe('17')
        expect(screen.getByText('Unsaved changes')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
        await screen.findByText('Save rejected for test')
        const puts = fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')
        expect(puts.map(([url]) => url)).toEqual(['/api/coinbase/config', '/api/coinbase/config'])
        expect(JSON.parse(puts[0][1].body)).toEqual(regimeEnabled ? { regime: { enabled: true } } : { [field]: true })
        const [, request] = puts[1]
        expect(JSON.parse(request.body)).toEqual(strategy === 'regime'
          ? { regime: { baseSizeUsdc: 9, minOrderSizeUsdc: 17 } }
          : { productId: 'ETH-USD', minOrderSize: 17 })
        if (outcome === 'persisted-not-applied') expect(screen.getByText(/Restart the engine to apply it/)).toBeTruthy()
      },
    )
  })

  it.each([
    [503, { success: false, persisted: true, applied: false, error: 'engine down' }, 'warning', 'Capital saved, not yet live', 'Restart the engine to apply it.', true],
    [400, { errors: ['depositedCapital must be 0 (auto-derive) or at least 100'] }, 'error', 'Adjust Failed', 'Deposited Capital must be 0 (auto-derive) or at least 100', false],
    [502, null, 'error', 'Adjust Failed', 'Could not save settings (HTTP 502)', false],
  ])('handles capital response %s and refreshes only saved values', async (status, body, type, title, message, refresh) => {
    mockApi(['PUT /api/coinbase/config?pair=BTC-USD'], async () => body === null ? new Response('Invalid JSON', { status: status }) : response(status, body))
    const fetchConfig = vi.fn(), fetchStatus = vi.fn(), addToast = vi.fn()
    render(<CapitalAdjust apy={{ availableCapital: 500, depositedCapital: 1000, maxUsdcDeployed: 1000 }} exchange="coinbase" pairQuery="?pair=BTC-USD" {...{ fetchConfig, fetchStatus, addToast }} />)
    fireEvent.click(screen.getByTitle('Click to adjust available capital (updates deposited & max)'))
    fireEvent.change(screen.getByLabelText('Available: $'), { target: { value: '750' } })
    fireEvent.click(screen.getByTitle('Apply'))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith({ type, title, message }))
    expect(fetchConfig).toHaveBeenCalledTimes(refresh ? 1 : 0)
    expect(fetchStatus).toHaveBeenCalledTimes(refresh ? 1 : 0)
  })

  it.each([
    ['manual', 400, { errors: ['kFactor: must be >= 0.2', 'minIntervalMs: must be >= 30000'] }, 'k Factor: must be >= 0.2; Min Interval: must be >= 30000', 'error', false],
    ['suggested', 400, { errors: ['kFactor: must be >= 0.2', 'minIntervalMs: must be >= 30000'] }, 'k Factor: must be >= 0.2; Min Interval: must be >= 30000', 'error', false],
    // Saved but not applied: the saved level must be refetched so the control shows it.
    ['manual', 503, { persisted: true, applied: false, error: 'Saved, but engine unavailable. Restart required.' }, 'Saved, but engine unavailable. Restart required.', 'warning', true],
    ['suggested', 503, { persisted: true, applied: false, error: 'Saved, but engine unavailable. Restart required.' }, 'Saved, but engine unavailable. Restart required.', 'warning', true],
  ])('shows %s aggressiveness save reasons for HTTP %s', async (mode, status, body, message, type, refresh) => {
    stubSave(status, body)
    const props = { config: { aggressiveness: 'moderate' }, exchange: 'coinbase', pairQuery: '', presets: { conservative: { kFactor: 0.8 } }, onConfigUpdate: vi.fn(), addToast: vi.fn() }
    if (mode === 'manual') {
      render(<AggressivenessControl {...props} />)
      fireEvent.click(screen.getByRole('button', { name: 'Conservative' }))
      expect(screen.getByText('k Factor')).toBeTruthy()
      expect(screen.getByText('Min Interval')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Apply Conservative' }))
    } else {
      render(<LongTermBiasPanel {...props} bias={{ ready: true, suggestedLevel: 'conservative', score: 0.5 }} />)
      fireEvent.click(screen.getByRole('button', { name: 'Apply Suggested (Conservative)' }))
    }
    await waitFor(() => expect(props.addToast).toHaveBeenCalledWith(expect.objectContaining({ type, message })))
    expect(props.onConfigUpdate).toHaveBeenCalledTimes(refresh ? 1 : 0)
  })

  it('previews all 11 aggressiveness parameters and highlights every changed value', () => {
    const preset = {
      kFactor: 0.8, minIntervalMs: 180000, maxIntervalMs: 7200000,
      entryOffsetBps: 25, entryOffsetUpBps: 13, entryOffsetDownBps: 38,
      orderStaleMs: 300000, cautionScale: 0.15, trendScale: 0,
      maxCycleBuys: 10, mergeProximityScale: 0.5,
    }
    const changed = { entryOffsetUpBps: 10, entryOffsetDownBps: 40, orderStaleMs: 450000, mergeProximityScale: 0.75 }
    render(<AggressivenessControl
      config={{ ...preset, ...changed, aggressiveness: 'custom' }}
      exchange="coinbase" pairQuery="" onConfigUpdate={vi.fn()}
      presets={{ conservative: preset, moderate: preset, aggressive: preset, maximum: preset }}
    />)
    fireEvent.click(screen.getByRole('button', { name: 'Conservative' }))

    const expected = [
      ['kFactor', 'k Factor', '0.8'],
      ['minIntervalMs', 'Min Interval', '3min'],
      ['maxIntervalMs', 'Max Interval', '2hr'],
      ['entryOffsetBps', 'Entry Offset (bps)', '25bps'],
      ['entryOffsetUpBps', 'Entry Offset Up (bps)', '13bps'],
      ['entryOffsetDownBps', 'Entry Offset Down (bps)', '38bps'],
      ['orderStaleMs', 'Order Stale Floor (ms)', '5min'],
      ['cautionScale', 'Caution Scale', '0.15'],
      ['trendScale', 'Trend Scale', '0'],
      ['maxCycleBuys', 'Max Cycle Buys', '10'],
      ['mergeProximityScale', 'Merge Proximity Scale', '0.5'],
    ]
    for (const [key, label, value] of expected) {
      const valueElement = screen.getByText(label).nextElementSibling
      expect(valueElement.textContent).toBe(value)
      expect(valueElement.className).toContain(changed[key] === undefined ? 'text-gray-300' : 'text-yellow-400')
    }
  })
})

describe('fund-config write serialization (issue #1747)', () => {
  const writeCalls = () => fetch.mock.calls.filter(([, o]) => o?.method === 'PUT')

  it.each(['Dry Run', 'Enabled', 'full save'])('sends one write and locks the other controls throughout a pending %s write', async action => {
    const write = deferred()
    mockApi([
      'GET /api/presets/aggressiveness',
      'PUT /api/gemini/config?pair=BTC-USD',
    ], async (url, options = {}) => {
      if (options.method === 'PUT') return write.promise
      return response(200, { presets: {} })
    })
    render(<ConfigEditor config={{ ...config, dryRun: true }} strategy="regime" exchange="gemini" pair="BTC-USD" engineRunning={false} />)
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '12' } })
    const save = screen.getByRole('button', { name: 'Save Configuration' })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    const enabled = screen.getByRole('switch', { name: 'Enabled' })
    const control = action === 'full save' ? save : action === 'Dry Run' ? dryRun : enabled
    act(() => {
      control.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      for (const other of [save, dryRun, enabled]) other.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(writeCalls()).toHaveLength(1)
    for (const button of [save, dryRun, enabled]) expect(button.disabled).toBe(true)
    await act(async () => write.resolve(response(200, { success: true, applied: true })))
    expect(dryRun.disabled).toBe(false)
    expect(enabled.disabled).toBe(false)
  })
})
