import React from 'react'
import { fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { REGIME_FIELDS } from '../../shared/regime-fields.mjs'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import { renderWithToasts as render } from './renderWithToasts'
import { renderFundConfig } from './fixtures/renderFundConfig'
import { DurationInput } from '../src/components/ui/FormControls'
import { DISCLOSURE_CARD_FIELDS, countChangedFromDefault, errorFieldMap } from '../src/utils/regimeCardState.mjs'
import { displayToMs, msToDisplay, pickDurationUnit } from '../src/utils/duration.mjs'
import { REGIME_DEFAULTS } from '../../shared/regime-fields.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'

beforeEach(() => { try { localStorage.clear() } catch { /* ignore */ } })

const stub = (putStatus = 200, putBody = { success: true, applied: true }) => mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => (
  options.method === 'PUT' ? jsonReply(putBody, putStatus) : Response.json({ presets: {} })))
const mount = (regime = {}) => renderFundConfig(render, { productId: 'BTC-USD', regime })
const card = title => screen.getByText(title, { selector: 'h3' }).closest('details')

describe('disclosure cards', () => {
  it('collapses the five advanced cards and leaves the rest open', async () => {
    await mount()
    for (const t of ['Order Execution', 'System Health', 'Safety & Tail Events', 'Regime Detection', 'Macro Regime (Multi-Timeframe)']) {
      expect(card(t).open).toBe(false)
    }
    for (const t of ['Volatility Clock', 'Regime Scaling', 'Entry Mode & Ladder', 'Take-Profit', 'Celestial Hierarchy', 'TP Auto-Management', 'Risk Caps']) {
      expect(screen.getByText(t, { selector: 'h3' }).closest('details')).toBeNull()
    }
  })

  it('shows a changed-from-default badge only for non-default saved values', async () => {
    await mount({ staleDataMs: REGIME_DEFAULTS.staleDataMs + 15000, safeRecoveryMs: REGIME_DEFAULTS.safeRecoveryMs, maxOpenOrders: REGIME_DEFAULTS.maxOpenOrders })
    expect(within(card('System Health')).getByText('1 changed from default')).toBeTruthy()
    expect(within(card('Order Execution')).queryByText(/changed from default/)).toBeNull()
  })

  it('opens on an unsaved edit and stays open', async () => {
    await mount()
    const details = card('Order Execution')
    fireEvent.change(screen.getByLabelText('Max Open Orders'), { target: { value: '9' } })
    expect(details.open).toBe(true)
    fireEvent.click(details.querySelector('summary'))
    expect(details.open).toBe(true)
  })

  it('opens the card named by a rejected save and keeps unrelated cards collapsed', async () => {
    stub(400, { error: 'regime.momentumMult must be between 0.1 and 5' })
    await mount({ momentumMult: 99 })
    fireEvent.change(screen.getByLabelText('Max Open Orders'), { target: { value: '9' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    await screen.findAllByText(/must be between 0.1 and 5/)
    expect(screen.getByLabelText('Momentum Mult').getAttribute('aria-invalid')).toBe('true')
    expect(card('Regime Detection').open).toBe(true)
    expect(card('System Health').open).toBe(false)
  })

  it('toggles by the summary and remembers the choice per card', async () => {
    const view = await mount()
    fireEvent.click(card('System Health').querySelector('summary'))
    expect(card('System Health').open).toBe(true)
    expect(localStorage.getItem('critical-mass:config-card-open:systemHealth')).toBe('1')
    view.unmount()
    await mount()
    expect(card('System Health').open).toBe(true)
    expect(card('Order Execution').open).toBe(false)
  })

  it('still works when storage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    await mount()
    fireEvent.click(card('System Health').querySelector('summary'))
    expect(card('System Health').open).toBe(true)
    vi.restoreAllMocks()
  })

  it('removes no field: collapsed cards keep every input in the DOM', async () => {
    await mount()
    for (const label of ['Stale Data', 'Safe Recovery', 'Reconcile Interval', 'Fill Drift Sweep', 'WebSocket Connect Grace', 'Divergence Scale %', 'Spread Pause', 'Max Spread (bps)', 'Momentum Mult', 'Entry Offset (bps)']) {
      expect(screen.getByLabelText(label)).toBeTruthy()
    }
  })

  it('saves divergence sizing and timer controls using their runtime keys', async () => {
    stub()
    await mount()
    fireEvent.change(screen.getByLabelText('Divergence Scale %'), { target: { value: '8' } })
    fireEvent.change(screen.getByLabelText('Fill Drift Sweep'), { target: { value: '10' } })
    fireEvent.change(screen.getByLabelText('WebSocket Connect Grace'), { target: { value: '45' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))

    await screen.findByText('Settings saved.')
    const request = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
    expect(JSON.parse(request[1].body)).toMatchObject({
      regime: { divergenceScalePct: 8, fillDriftSweepMs: 600000, wsConnectGraceMs: 45000 },
    })
  })

  it('opening a card leaves the untouched form clean', async () => {
    stub()
    await mount({ staleDataMs: 45000 })
    fireEvent.click(card('System Health').querySelector('summary'))
    const save = screen.getByRole('button', { name: /Save Configuration/ })
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(fetch.mock.calls.some(([, o]) => o?.method === 'PUT')).toBe(false)
  })

  it('explains that the Long-Term Bias group has no effect while Long-Term Bias is off', async () => {
    const notice = /Long-Term Bias is off, so the other settings in this group have no effect/
    await mount({ macroEnabled: true, longTermBiasEnabled: false })
    expect(screen.getByText(notice)).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Long-Term Bias'))
    expect(screen.queryByText(notice)).toBeNull()
  })

  it('shows no Long-Term Bias notice while Long-Term Bias is on', async () => {
    await mount({ macroEnabled: true, longTermBiasEnabled: true })
    expect(screen.queryByText(/Long-Term Bias is off/)).toBeNull()
  })

  it('makes Product ID read-only for an existing fund', async () => {
    await mount()
    const input = screen.getByLabelText('Product ID')
    expect(input.readOnly).toBe(true)
    fireEvent.change(input, { target: { value: 'ETH-USD' } })
    expect(input.value).toBe('BTC-USD')
    expect(screen.queryByText('Unsaved changes')).toBeNull()
  })

  it('renders every editable field and assigns each disclosure its rendered fields', async () => {
    stub()
    // Auto-switch exposes the ladder settings while reactive mode still shows tail events.
    const regime = { entryMode: 'reactive', ladderAutoSwitch: true, macroEnabled: true,
      cashPacingEnabled: true, tpAutoManaged: true, sizeAutoManaged: true, sizeAutoCycleBuys: true,
      recoveryTargetsEnabled: true, minBuyEnabled: true }
    await mount(regime)
    render(<AggressivenessControl config={regime} presets={{}} />)
    const controlNames = root => [...root.querySelectorAll('input[name], select[name], button[name]')].map(el => el.name)
    expect([...new Set(controlNames(document))].sort()).toEqual(REGIME_FIELDS.filter(f => f.editable).map(f => f.key).sort())
    const titles = { orderExecution: 'Order Execution', systemHealth: 'System Health', safetyTail: 'Safety & Tail Events',
      regimeDetection: 'Regime Detection', macro: 'Macro Regime (Multi-Timeframe)' }
    for (const [id, title] of Object.entries(titles)) {
      expect(controlNames(card(title))).toEqual(DISCLOSURE_CARD_FIELDS[id])
    }
  })
})

describe('state helpers', () => {
  it('counts only saved values that differ from a known default', () => {
    expect(countChangedFromDefault(['a', 'b', 'c', 'd'], { a: 1, b: 2, c: 3 }, { a: 1, b: 5, d: 1 })).toBe(1)
    expect(countChangedFromDefault(['a'], { a: 1 }, undefined)).toBe(0)
  })
  it('finds field keys in server messages by whole name', () => {
    expect(Object.keys(errorFieldMap('regime.staleDataMs must be 1000-60000; maxOpenOrders too high'))).toEqual(['maxOpenOrders', 'staleDataMs'])
    expect(Object.keys(errorFieldMap('maxOpenOrdersX bad'))).toEqual([])
  })
})

describe('DurationInput', () => {
  it('round-trips milliseconds exactly', () => {
    expect(pickDurationUnit(120000)).toBe('min')
    expect(msToDisplay(120000, 'min')).toBe(2)
    expect(pickDurationUnit(90000)).toBe('s')
    expect(msToDisplay(90000, 's')).toBe(90)
    expect(msToDisplay(1500, 's')).toBe(1.5)
    expect(pickDurationUnit(0)).toBe('s')
    for (const ms of [1, 999, 1500, 30000, 120000, 123456]) {
      for (const unit of ['s', 'min']) expect(displayToMs(msToDisplay(ms, unit), unit)).toBe(ms)
    }
    expect(displayToMs(0.1 + 0.2, 's')).toBe(300)
  })

  it('shows minutes or seconds, emits milliseconds, and changing the unit alone emits nothing', () => {
    const onChange = vi.fn()
    render(<DurationInput label="Stale" value={120000} onChange={onChange} />)
    const input = screen.getByLabelText('Stale')
    expect(input.value).toBe('2')
    expect(screen.getByLabelText('Stale unit').value).toBe('min')
    fireEvent.change(screen.getByLabelText('Stale unit'), { target: { value: 's' } })
    expect(input.value).toBe('120')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '90' } })
    expect(onChange).toHaveBeenLastCalledWith(90000)
    fireEvent.change(screen.getByLabelText('Stale unit'), { target: { value: 'min' } })
    fireEvent.change(input, { target: { value: '1.5' } })
    expect(onChange).toHaveBeenLastCalledWith(90000)
  })

  it('shows a non-round value in seconds and ignores a cleared field', () => {
    const onChange = vi.fn()
    render(<DurationInput label="Stale" value={45500} onChange={onChange} />)
    expect(screen.getByLabelText('Stale').value).toBe('45.5')
    expect(screen.getByLabelText('Stale unit').value).toBe('s')
    fireEvent.change(screen.getByLabelText('Stale'), { target: { value: '' } })
    expect(onChange).not.toHaveBeenCalled()
  })
})
