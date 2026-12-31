import React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import { describe, expect, it, vi } from 'vitest'
import { renderFundConfig } from './fixtures/renderFundConfig'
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
  ])('humanizes both keys in %s must not exceed %s errors', (lower, upper, lowerLabel, upperLabel) => {
    expect(humanizeConfigError(`${lower} must not exceed ${upper}`)).toBe(`${lowerLabel} must not exceed ${upperLabel}`)
  })

  it('labels the editable fund fields and leaves legacy field names as returned by the API', () => {
    expect(humanizeConfigError('productId: must be a non-empty string; dryRun: expected boolean, got string'))
      .toBe('Product ID: must be a non-empty string; Dry Run: expected boolean, got string')
    const legacyErrors = 'enabled: unknown field; totalAllocation: unknown field; consolidateInterval: unknown field'
    expect(humanizeConfigError(legacyErrors)).toBe(legacyErrors)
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

  it('publishes the action bar height for focus scroll padding while mounted (#3426)', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(134)
    const view = await renderFundConfig(render, config)
    const published = () => document.documentElement.style.getPropertyValue('--sticky-top-height')
    expect(published()).toBe('134px')
    view.unmount()
    expect(published()).toBe('0px')
    height.mockRestore()
  })

  it('keeps the labelled Dry Run switch through dirty, pending and reset states, and a regime fund has no Enabled switch', async () => {
    let finishToggle
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], (url, options = {}) => options.method === 'PUT'
      ? new Promise(resolve => { finishToggle = () => resolve(response(200, { success: true, applied: true })) })
      : Promise.resolve(response(200, { presets: {} })))
    const onSave = vi.fn()
    await renderFundConfig(render, { ...config, dryRun: false }, { onSave })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    expect(screen.queryByRole('switch', { name: 'Enabled' })).toBeNull()

    fireEvent.change(screen.getByLabelText('Base Size (USD)'), { target: { value: '9' } })
    expect(screen.getByText('1 field changed in Core Strategy')).toBeTruthy()
    fireEvent.click(dryRun)
    expect(dryRun.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('button', { name: 'Discard', exact: true }).disabled).toBe(true)
    expect(dryRun.getAttribute('aria-checked')).toBe('true')
    await act(async () => finishToggle())

    expect(dryRun.disabled).toBe(false)
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Base Size (USD)').value).toBe('9')
    fireEvent.blur(screen.getByLabelText('Base Size (USD)')) // a number field shows its typed text until blurred
    fireEvent.click(screen.getByRole('button', { name: 'Discard', exact: true }))
    expect(screen.getByLabelText('Base Size (USD)').value).toBe(String(REGIME_DEFAULTS.baseSizeUsdc))
    expect(screen.queryByText(/field.*changed/)).toBeNull()
    expect(dryRun.getAttribute('aria-checked')).toBe('true')
  })

  it('tells the operator when a saved change takes effect', async () => {
    stubSave(200, {})
    await renderFundConfig(render, config)
    expect(screen.getByText('Saved settings are applied to the running engine immediately. Dry Run can be changed while the fund is stopped.')).toBeTruthy()
  })

  it('humanizes all joined full-save field errors and retains the draft', async () => {
    stubSave(400, { error: 'regime.ladderMaxAthDropPct must be between 10 and 95; minOrderSizeUsdc must be between 1 and 100; maxAssetExposure must be 0 (uncapped) or between 0.01 and 10.0; tpAbsoluteMin must be between 0.01 and 1.0' })
    await renderFundConfig(render, config)
    fireEvent.change(screen.getByLabelText('Min Order Size (USD)'), { target: { value: '999' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText('Max ATH Drop % must be between 10 and 95; Min Order Size must be between 1 and 100; Max Asset Exposure must be 0 (uncapped) or between 0.01 and 10.0; TP Absolute Min % must be between 0.01 and 1.0')
    expect(screen.getByLabelText('Min Order Size (USD)').value).toBe('999')
  })

  it.each(['toggle', 'full save'])('keeps saved state and refreshes after persisted-not-applied %s', async (action) => {
    const saved = { ...config, dryRun: true }
    stubSave(503, { persisted: true, applied: false, config: saved, error: 'engine unavailable' })
    const onSave = vi.fn()
    await renderFundConfig(render, config, { onSave })
    if (action === 'full save') fireEvent.change(screen.getByLabelText('Min Order Size (USD)'), { target: { value: '12' } })
    fireEvent.click(action === 'toggle' ? screen.getByRole('switch', { name: 'Dry Run' }) : screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText(action === 'toggle' ? /Restart the engine to apply it/ : /Save again to retry/)
    if (action === 'toggle') expect(screen.getByRole('switch', { name: 'Dry Run' }).getAttribute('aria-checked')).toBe('true')
    else expect(screen.getByLabelText('Min Order Size (USD)').value).toBe('12')
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('shows what is on disk when a not-applied save is discarded', async () => {
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => options.method === 'PUT'
      ? response(503, { persisted: true, applied: false, error: 'engine starting' })
      : response(200, { presets: {} }))
    const stored = { ...config, regime: { ...config.regime } }
    await renderFundConfig(render, stored)
    fireEvent.change(screen.getByLabelText('Min Order Size (USD)'), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText(/Save again to retry/)
    stored.regime.minOrderSizeUsdc = 12
    fireEvent.blur(screen.getByLabelText('Min Order Size (USD)'))
    // A failed reload keeps the draft, so the save can still be retried.
    const online = fetch
    vi.stubGlobal('fetch', vi.fn(async () => response(500, { error: 'offline' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Discard', exact: true })))
    expect(screen.getByText('1 field changed in Core Strategy')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(false)
    vi.stubGlobal('fetch', online)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Discard', exact: true })))
    expect(screen.getByLabelText('Min Order Size (USD)').value).toBe('12')
    expect(screen.queryByText(/field.*changed/)).toBeNull()
  })

  it.each([
    ['sends the same fields again', '12'],
    ['sends a value typed back to the old one', String(REGIME_DEFAULTS.minOrderSizeUsdc)],
  ])('keeps a not-applied save dirty, and the next Save %s', async (_label, retryValue) => {
    let writes = 0
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => {
      if (options.method !== 'PUT') return response(200, { presets: {} })
      writes += 1
      return writes === 1
        ? response(503, { persisted: true, applied: false, error: 'engine starting' })
        : response(200, { success: true, applied: true })
    })
    await renderFundConfig(render, config)
    const field = screen.getByLabelText('Min Order Size (USD)')
    fireEvent.change(field, { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText(/Save again to retry/)
    expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(false)
    fireEvent.change(field, { target: { value: retryValue } })
    expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findByText('Settings saved.')
    const bodies = fetch.mock.calls.filter(([, options]) => options?.method === 'PUT').map(([, options]) => JSON.parse(options.body))
    expect(bodies).toEqual([{ regime: { minOrderSizeUsdc: 12 } }, { regime: { minOrderSizeUsdc: Number(retryValue) } }])
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    expect(screen.queryByRole('button', { name: /Save Configuration/ })).toBeNull()
  })

  it('disables Dry Run on a running regime fund with a hint, and sends no write', async () => {
    stubSave(200, { success: true, applied: true })
    await renderFundConfig(render, { ...config, dryRun: true }, { engineRunning: true })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    expect(dryRun.disabled).toBe(true)
    expect(screen.getByText('Stop the fund to change Dry Run.')).toBeTruthy()
    expect(screen.getByText('Saves immediately')).toBeTruthy()
    expect(screen.getByText('Staged until saved')).toBeTruthy()
    expect(dryRun.getAttribute('aria-describedby')).toBeTruthy()
    dryRun.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
  })

  it.each([
    ['stopped', false],
    ['of unknown status', null],
    ['already reported running', true],
  ])('locks Dry Run while a fund that is %s has a start in flight, and sends no write', async (_label, engineRunning) => {
    stubSave(200, { success: true, applied: true })
    await renderFundConfig(render, { ...config, dryRun: true }, { engineRunning, engineStarting: true })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    expect(dryRun.disabled).toBe(true)
    expect(screen.getByText('Wait for the fund to finish starting before changing Dry Run.')).toBeTruthy()
    expect(screen.queryByText('Stop the fund to change Dry Run.')).toBeNull()
    expect(screen.getByText('Saves immediately')).toBeTruthy()
    dryRun.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
  })

  it.each([
    ['a stopped regime fund', false],
    ['a regime fund whose engine status is unknown', null],
  ])('keeps the Dry Run switch working on %s', async (_label, engineRunning) => {
    stubSave(200, { success: true, applied: true, config: { ...config, dryRun: false } })
    await renderFundConfig(render, { ...config, dryRun: true }, { engineRunning })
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
    await renderFundConfig(render, { ...config, dryRun: true }, { engineRunning: false, onSave })
    fireEvent.click(screen.getByRole('switch', { name: 'Dry Run' }))
    await screen.findByText('Stop the fund before changing Dry Run. The mode is chosen when the engine starts.')
    expect(screen.getByRole('switch', { name: 'Dry Run' }).getAttribute('aria-checked')).toBe('true')
    expect(onSave).not.toHaveBeenCalled()
  })

  describe('Dry Run autosave preserves the draft', () => {
    const toggle = 'Dry Run'
    it.each(['persisted-not-applied', 'success', 'empty success', 'unpersisted failure'])(
      'keeps unrelated edits and the next Save diff after %s', async outcome => {
        const initial = {
          ...config, dryRun: false,
          regime: { ...config.regime, minOrderSizeUsdc: 5 },
        }
        const persisted = outcome !== 'unpersisted failure'
        const saved = { ...initial, dryRun: true }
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
        await renderFundConfig(render, initial, { onSave })
        // Product ID is read-only once set, so edit another field.
        const editLabel = 'Base Size (USD)'
        const editValue = '9'
        fireEvent.change(screen.getByLabelText(editLabel), { target: { value: editValue } })
        const orderLabel = 'Min Order Size (USD)'
        fireEvent.change(screen.getByLabelText(orderLabel), { target: { value: '17' } })
        // Blurring exposes the committed config value instead of FormInput's
        // focused text buffer, so the test detects a replaced draft.
        fireEvent.blur(screen.getByLabelText(orderLabel))
        fireEvent.click(screen.getByRole('switch', { name: toggle }))
        if (outcome === 'persisted-not-applied') await screen.findByText(/Restart the engine to apply it/)
        else await screen.findByText(persisted ? `${toggle} saved` : 'Toggle rejected for test')
        expect(onSave).toHaveBeenCalledTimes(persisted ? 1 : 0)
        expect(screen.getByRole('switch', { name: toggle }).getAttribute('aria-checked')).toBe(String(persisted))
        expect(screen.getByLabelText(editLabel).value).toBe(editValue)
        expect(screen.getByLabelText(orderLabel).value).toBe('17')
        expect(screen.getByText('2 fields changed in Core Strategy')).toBeTruthy()
        fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
        await screen.findByText('Save rejected for test')
        const puts = fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')
        expect(puts.map(([url]) => url)).toEqual(['/api/coinbase/config', '/api/coinbase/config'])
        expect(JSON.parse(puts[0][1].body)).toEqual({ dryRun: true })
        const [, request] = puts[1]
        expect(JSON.parse(request.body)).toEqual({ regime: { baseSizeUsdc: 9, minOrderSizeUsdc: 17 } })
        if (outcome === 'persisted-not-applied') expect(screen.getByText(/Restart the engine to apply it/)).toBeTruthy()
      },
    )
  })

  it('keeps the typed capital amount open after a failed save so Apply can retry it', async () => {
    const put = vi.fn()
      .mockResolvedValueOnce(response(400, { errors: ['depositedCapital must be 0 (auto-derive) or at least 100'] }))
      .mockResolvedValueOnce(response(200, { success: true, applied: true, config: { regime: { depositedCapital: 750, maxUsdcDeployed: 750 } } }))
    mockApi(['PUT /api/coinbase/config?pair=BTC-USD'], async () => put())
    const fetchConfig = vi.fn(), fetchStatus = vi.fn(), addToast = vi.fn()
    render(<CapitalAdjust apy={{ availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 }} exchange="coinbase" pairQuery="?pair=BTC-USD" {...{ fetchConfig, fetchStatus, addToast }} />)
    fireEvent.click(screen.getByTitle('Click to adjust available capital (updates deposited & max)'))
    fireEvent.change(screen.getByLabelText('Available: $'), { target: { value: '750' } })
    fireEvent.click(screen.getByTitle('Apply'))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Adjust Failed' })))
    expect(screen.getByLabelText('Available: $').value).toBe('750')
    expect(fetchConfig).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTitle('Apply'))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Capital Adjusted' })))
    expect(put).toHaveBeenCalledTimes(2)
    expect(screen.queryByLabelText('Available: $')).toBeNull()
  })

  it.each([
    [503, { success: false, persisted: false, applied: false, error: 'Nothing was saved because the engine did not confirm the change: engine down' }, 'error', 'Adjust Failed', 'Nothing was saved because the engine did not confirm the change: engine down'],
    [400, { errors: ['depositedCapital must be 0 (auto-derive) or at least 100'] }, 'error', 'Adjust Failed', 'Deposited Capital must be 0 (auto-derive) or at least 100'],
    [502, null, 'error', 'Adjust Failed', 'Could not save settings: the server is temporarily unavailable. The request may have been applied; refresh status before retrying.'],
  ])('handles capital response %s without refreshing or dropping the draft', async (status, body, type, title, message) => {
    mockApi(['PUT /api/coinbase/config?pair=BTC-USD'], async () => body === null ? new Response('Invalid JSON', { status: status }) : response(status, body))
    const fetchConfig = vi.fn(), fetchStatus = vi.fn(), addToast = vi.fn()
    render(<CapitalAdjust apy={{ availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000 }} exchange="coinbase" pairQuery="?pair=BTC-USD" {...{ fetchConfig, fetchStatus, addToast }} />)
    fireEvent.click(screen.getByTitle('Click to adjust available capital (updates deposited & max)'))
    fireEvent.change(screen.getByLabelText('Available: $'), { target: { value: '750' } })
    fireEvent.click(screen.getByTitle('Apply'))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith({ type, title, message }))
    expect(fetchConfig).not.toHaveBeenCalled()
    expect(fetchStatus).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Available: $').value).toBe('750')
  })

  it.each([
    [400, { errors: ['kFactor: must be >= 0.2', 'minIntervalMs: must be >= 30000'] }, 'k Factor: must be >= 0.2; Min Interval: must be >= 30000', 'error', false],
    // Saved but not applied: the saved level must be refetched so the control shows it.
    [503, { persisted: true, applied: false, error: 'Saved, but engine unavailable. Restart required.' }, 'Saved, but engine unavailable. Restart required.', 'warning', true],
  ])('shows suggested aggressiveness save reasons for HTTP %s', async (status, body, message, type, refresh) => {
    stubSave(status, body)
    const props = { config: { aggressiveness: 'moderate' }, exchange: 'coinbase', pairQuery: '', presets: { conservative: { kFactor: 0.8 } }, onConfigUpdate: vi.fn(), addToast: vi.fn() }
    render(<LongTermBiasPanel {...props} aggressiveness={{ active: true, used: 0.5, recommendation: { level: 'conservative', reason: 'Conservative: the long-term trend is down' } }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Apply Suggested (Conservative)' }))
    await waitFor(() => expect(props.addToast).toHaveBeenCalledWith(expect.objectContaining({ type, message })))
    expect(props.onConfigUpdate).toHaveBeenCalledTimes(refresh ? 1 : 0)
  })

  it('stages aggressiveness presets with manual regime edits, saves them in one payload, and reverts both on Discard', async () => {
    const presets = {
      conservative: { kFactor: 0.8, minIntervalMs: 180000, maxIntervalMs: 7200000, entryOffsetBps: 25, entryOffsetUpBps: 13, entryOffsetDownBps: 38, orderStaleMs: 300000, cautionScale: 0.15, trendScale: 0, mergeProximityScale: 0.5 },
      moderate: { kFactor: 0.55, minIntervalMs: 120000, maxIntervalMs: 1800000, entryOffsetBps: 15, entryOffsetUpBps: 8, entryOffsetDownBps: 22, orderStaleMs: 240000, cautionScale: 0.6, trendScale: 0.2, mergeProximityScale: 0.65 },
      aggressive: { kFactor: 0.4, minIntervalMs: 60000, maxIntervalMs: 900000, entryOffsetBps: 10, entryOffsetUpBps: 5, entryOffsetDownBps: 15, orderStaleMs: 180000, cautionScale: 0.75, trendScale: 0.35, mergeProximityScale: 0.8 },
      maximum: { kFactor: 0.25, minIntervalMs: 30000, maxIntervalMs: 600000, entryOffsetBps: 5, entryOffsetUpBps: 3, entryOffsetDownBps: 10, orderStaleMs: 120000, cautionScale: 0.9, trendScale: 0.5, mergeProximityScale: 0.9 },
    }
    const baseConfig = {
      productId: 'BTC-USDC',
      dryRun: true,
      regime: {
        baseSizeUsdc: 50,
        aggressiveness: 'conservative',
        aggressivenessAutoFollow: true,
        ...presets.conservative,
      },
    }
    const puts = []
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => {
      if (options.method === 'PUT') {
        const body = JSON.parse(options.body)
        puts.push(body)
        return response(200, {
          success: true,
          applied: true,
          config: { ...baseConfig, regime: { ...baseConfig.regime, ...body.regime } },
        })
      }
      return response(200, { presets })
    })

    await renderFundConfig(render, baseConfig)

    // Edit a manual regime field and stage Moderate preset
    const baseSizeInput = screen.getByLabelText('Base Size (USDC)')
    fireEvent.change(baseSizeInput, { target: { value: '75' } })
    fireEvent.blur(baseSizeInput)
    fireEvent.click(screen.getByRole('button', { name: 'Moderate' }))

    expect(puts).toHaveLength(0)
    expect(screen.getByText('Preset:').textContent).toContain('Moderate')
    expect(screen.getByText('Preset:').textContent).toContain('Staged')
    expect(screen.getByText('Auto-follow:').textContent).toContain('Off')
    expect(screen.getByText('Staged in draft. Click Save Configuration below to apply all changes together.')).toBeTruthy()
    expect(screen.getByLabelText('k Factor (ATR mult)').value).toBe('0.55')
    expect(baseSizeInput.value).toBe('75')

    // Discard reverts both the preset and the manual edit
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(baseSizeInput.value).toBe('50')
    expect(screen.getByLabelText('k Factor (ATR mult)').value).toBe('0.8')
    expect(screen.getByText('Auto-follow:').textContent).toContain('On')
    expect(screen.getByText('Preset:').textContent).not.toContain('Staged')

    // Edit and stage again, then Save Configuration in one combined payload
    fireEvent.change(baseSizeInput, { target: { value: '80' } })
    fireEvent.blur(baseSizeInput)
    fireEvent.click(screen.getByRole('button', { name: 'Moderate' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }))

    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({
      regime: {
        baseSizeUsdc: 80,
        aggressiveness: 'moderate',
        aggressivenessAutoFollow: false,
        ...presets.moderate,
      },
    })
  })

  it('clears stale fieldErrors on preset keys when a preset is staged', async () => {
    const presets = {
      conservative: { kFactor: 0.8, minIntervalMs: 180000, maxIntervalMs: 7200000, entryOffsetBps: 25, entryOffsetUpBps: 13, entryOffsetDownBps: 38, orderStaleMs: 300000, cautionScale: 0.15, trendScale: 0, mergeProximityScale: 0.5 },
      moderate: { kFactor: 0.55, minIntervalMs: 120000, maxIntervalMs: 1800000, entryOffsetBps: 15, entryOffsetUpBps: 8, entryOffsetDownBps: 22, orderStaleMs: 240000, cautionScale: 0.6, trendScale: 0.2, mergeProximityScale: 0.65 },
    }
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => {
      if (options.method === 'PUT') {
        return response(400, { errors: ['regime.kFactor: must be >= 0.2'] })
      }
      return response(200, { presets })
    })

    await renderFundConfig(render, {
      productId: 'BTC-USDC',
      regime: { aggressiveness: 'conservative', ...presets.conservative },
    })

    const kFactorInput = screen.getByLabelText('k Factor (ATR mult)')
    fireEvent.change(kFactorInput, { target: { value: '0.1' } })
    fireEvent.blur(kFactorInput)
    fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }))
    await waitFor(() => expect(kFactorInput.getAttribute('aria-invalid')).toBe('true'))

    fireEvent.click(screen.getByRole('button', { name: 'Moderate' }))
    expect(kFactorInput.getAttribute('aria-invalid')).toBeNull()
  })

  it('previews all 10 aggressiveness parameters and highlights every changed value', () => {
    const preset = {
      kFactor: 0.8, minIntervalMs: 180000, maxIntervalMs: 7200000,
      entryOffsetBps: 25, entryOffsetUpBps: 13, entryOffsetDownBps: 38,
      orderStaleMs: 300000, cautionScale: 0.15, trendScale: 0,
      mergeProximityScale: 0.5,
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
      ['entryOffsetUpBps', 'Entry Offset Up (bps)', '10bps → 13bps'],
      ['entryOffsetDownBps', 'Entry Offset Down (bps)', '40bps → 38bps'],
      ['orderStaleMs', 'Order Stale Floor (ms)', '7.5min → 5min'],
      ['cautionScale', 'Caution Scale', '0.15'],
      ['trendScale', 'Trend Scale', '0'],
      ['mergeProximityScale', 'Merge Proximity Scale', '0.75 → 0.5'],
    ]
    for (const [key, label, value] of expected) {
      const valueElement = screen.getByText(label).nextElementSibling
      expect(valueElement.textContent).toBe(value)
      expect(valueElement.className).toContain(changed[key] === undefined ? 'text-gray-300' : 'text-yellow-400')
    }
  })

  it('shows structured field diffs, tab counts, and pre-save Auto-follow warning in StickySaveBar', async () => {
    stubSave(200, { success: true, applied: true })
    await renderFundConfig(render, {
      productId: 'BTC-USDC',
      regime: {
        aggressivenessAutoFollow: true,
        kFactor: 0.65,
        maxUsdcDeployed: 5000,
      },
    })

    // Edit a Core Strategy preset-level field (kFactor) and a Risk & Safety field (maxUsdcDeployed)
    fireEvent.change(screen.getByLabelText('k Factor (ATR mult)'), { target: { value: '0.5' } })
    expect(screen.getByText('1 field changed in Core Strategy')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: /Risk & Safety/ }))
    fireEvent.change(screen.getByLabelText('Max Deployed (USDC)'), { target: { value: '7500' } })
    expect(screen.getByText('2 fields changed across 2 tabs')).toBeTruthy()

    const diffToggle = screen.getByRole('button', { name: 'View diff' })
    expect(diffToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(diffToggle)
    expect(screen.getByRole('button', { name: 'Hide diff' }).getAttribute('aria-expanded')).toBe('true')

    const diffPanel = document.querySelector('[data-save-bar-diff]')
    expect(diffPanel).toBeTruthy()
    expect(diffPanel.textContent).toContain('Saved settings apply immediately to the running engine.')
    expect(diffPanel.textContent).toContain('Saving these preset-level changes will turn Auto-follow off.')
    expect(diffPanel.textContent).toContain('Core Strategy')
    expect(diffPanel.textContent).toContain('k Factor')
    expect(diffPanel.textContent).toContain('0.65 → 0.5')
    expect(diffPanel.textContent).toContain('Risk & Safety')
    expect(diffPanel.textContent).toContain('Max Deployed (USDC)')
    expect(diffPanel.textContent).toContain('5000 → 7500')
  })

  it('does not warn about turning Auto-follow off when a kFactor edit stays within preset tolerance (0.65 → 0.655)', async () => {
    stubSave(200, { success: true, applied: true })
    await renderFundConfig(render, {
      productId: 'BTC-USDC',
      regime: {
        aggressivenessAutoFollow: true,
        kFactor: 0.65,
      },
    })

    fireEvent.change(screen.getByLabelText('k Factor (ATR mult)'), { target: { value: '0.655' } })
    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))

    const diffPanel = document.querySelector('[data-save-bar-diff]')
    expect(diffPanel).toBeTruthy()
    expect(diffPanel.textContent).toContain('0.65 → 0.655')
    expect(diffPanel.textContent).toContain('Saved settings apply immediately to the running engine.')
    expect(diffPanel.textContent).not.toContain('Saving these preset-level changes will turn Auto-follow off.')
  })
})

describe('fund-config write serialization (issue #1747)', () => {
  const writeCalls = () => fetch.mock.calls.filter(([, o]) => o?.method === 'PUT')

  it.each(['Dry Run', 'full save'])('sends one write and locks the other controls throughout a pending %s write', async action => {
    const write = deferred()
    mockApi([
      'GET /api/presets/aggressiveness',
      'PUT /api/gemini/config?pair=BTC-USD',
    ], async (url, options = {}) => {
      if (options.method === 'PUT') return write.promise
      return response(200, { presets: {} })
    })
    await renderFundConfig(render, { ...config, dryRun: true }, { exchange: 'gemini', pair: 'BTC-USD', engineRunning: false })
    fireEvent.change(screen.getByLabelText('Min Order Size (USD)'), { target: { value: '12' } })
    const save = screen.getByRole('button', { name: 'Save Configuration' })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    const control = action === 'full save' ? save : dryRun
    act(() => {
      control.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      for (const other of [save, dryRun]) other.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(writeCalls()).toHaveLength(1)
    // The pressed control stays focusable (aria-disabled); the other one is locked.
    for (const button of [save, dryRun]) expect(button.disabled || button.getAttribute('aria-disabled') === 'true').toBe(true)
    await act(async () => write.resolve(response(200, { success: true, applied: true })))
    expect(dryRun.disabled).toBe(false)
  })
})
