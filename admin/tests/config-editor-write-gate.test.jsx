import React from 'react'
import { createRequire } from 'node:module'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import ConfigEditor from '../src/components/ConfigEditor'
import { jsonReply, mockApi } from './fixtures/vitestApi'

// Replaces the source-text assertions of tests/config-editor-write-gate.test.js
// (issues #455, #868, #1983) with behaviour checks on the rendered editor.
vi.mock('../src/utils/productId.mjs', () => ({ getBaseCurrency: () => 'BTC', getQuoteCurrency: () => 'USD' }))
const { REGIME_DEFAULTS } = createRequire(import.meta.url)('../../src/config-utils')

const response = (status, body) => jsonReply(body, status)
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const presets = { conservative: { kFactor: 0.8 }, moderate: { kFactor: 1 }, aggressive: { kFactor: 1.2 }, maximum: { kFactor: 1.4 } }
const regimeConfig = { productId: 'BTC-USD', dryRun: false, regime: { enabled: false, minOrderSizeUsdc: 5 } }
const writes = (method) => fetch.mock.calls.filter(([url, o]) => o?.method === method && !String(url).includes('presets'))

describe('ConfigEditor shared write gate (#455)', () => {
  it('a pending full save locks every fund-config control, a second Save starts no second write, and presets stay editable', async () => {
    const put = deferred()
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, o = {}) => {
      if (String(url).includes('presets')) return response(200, { presets })
      return o.method === 'PUT' ? put.promise : response(200, {})
    })
    render(<ConfigEditor config={regimeConfig} strategy="regime" />)
    await screen.findByRole('button', { name: /Conservative/ })
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '9' } })
    const save = screen.getByRole('button', { name: /Save Configuration/ })
    fireEvent.click(save)
    expect(screen.getByLabelText('Min Order Size ($)').matches(':disabled')).toBe(true)
    expect(screen.getByLabelText('Max Open Orders').matches(':disabled')).toBe(true)
    for (const name of ['Enabled', 'Dry Run']) expect(screen.getByRole('switch', { name }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Discard', exact: true }).disabled).toBe(true)
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    fireEvent.click(screen.getByRole('switch', { name: 'Dry Run' }))
    expect(writes('PUT')).toHaveLength(1)
    // Global preset editing is outside the gate.
    fireEvent.click(screen.getByRole('button', { name: /Conservative/ }))
    expect(screen.getByLabelText('k Factor').matches(':disabled')).toBe(false)
    await act(async () => put.resolve(response(200, { success: true, applied: true })))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Dry Run' }).disabled).toBe(false))
    expect(screen.getByLabelText('Min Order Size ($)').matches(':disabled')).toBe(false)
    expect(save.disabled).toBe(true)
  })

  it('a pending toggle autosave locks Save, the other toggle and the DCA fields, and releases them when it settles', async () => {
    const toggle = deferred()
    mockApi(['PUT /api/coinbase/config'], async (url, o = {}) => o.method === 'PUT' ? toggle.promise : response(200, {}))
    render(<ConfigEditor config={{ productId: 'BTC-USD', dryRun: false, enabled: false, intervalType: 'daily' }} strategy="dca" />)
    fireEvent.click(screen.getByRole('switch', { name: 'Dry Run' }))
    expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(true)
    expect(screen.getByRole('switch', { name: 'Enabled' }).disabled).toBe(true)
    expect(screen.getByLabelText('Product ID').matches(':disabled')).toBe(true)
    fireEvent.click(screen.getByRole('switch', { name: 'Enabled' }))
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    expect(writes('PUT')).toHaveLength(1)
    expect(JSON.parse(writes('PUT')[0][1].body)).toEqual({ dryRun: true })
    await act(async () => toggle.resolve(response(200, { success: true, applied: true })))
    expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(true)
    expect(screen.getByLabelText('Product ID').matches(':disabled')).toBe(false)
  })

  it('keeps an acknowledged Dry Run toggle when an older status arrives during an unrelated draft edit', async () => {
    mockApi([
      'GET /api/presets/aggressiveness',
      'PUT /api/coinbase/config',
    ], async (url, options) => String(url).includes('presets')
      ? response(200, { presets })
      : response(200, JSON.parse(options.body).dryRun === true ? { success: true, applied: true, config: { dryRun: true } } : { success: true, applied: true }))
    const { rerender } = render(<ConfigEditor config={regimeConfig} strategy="regime" />)
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '9' } })
    const dryRun = screen.getByRole('switch', { name: 'Dry Run' })
    fireEvent.click(dryRun)
    await waitFor(() => expect(dryRun.disabled).toBe(false))
    expect(dryRun.getAttribute('aria-checked')).toBe('true')

    rerender(<ConfigEditor config={{ ...regimeConfig }} strategy="regime" />)
    expect(dryRun.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByLabelText('Min Order Size ($)').value).toBe('9')
    expect(JSON.parse(writes('PUT')[0][1].body)).toEqual({ dryRun: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }))
    expect(JSON.parse(writes('PUT')[1][1].body)).toEqual({ regime: { minOrderSizeUsdc: 9 } })
    await screen.findByText('Settings saved.')
    expect(dryRun.getAttribute('aria-checked')).toBe('true')
  })

  it('an edit made while a full save is in flight cannot be submitted by a second write', async () => {
    const put = deferred()
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, o = {}) => String(url).includes('presets') ? response(200, { presets }) : o.method === 'PUT' ? put.promise : response(200, {}))
    render(<ConfigEditor config={regimeConfig} strategy="regime" />)
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '9' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '12' } })
    expect(JSON.parse(writes('PUT')[0][1].body)).toEqual({ regime: { minOrderSizeUsdc: 9 } })
    await act(async () => put.resolve(response(200, { success: true, applied: true })))
  })
})

describe('ConfigEditor zero-valued and defaulted fields (#868, #1983)', () => {
  it('shows the server default for every absent regime field and never invents an empty one', () => {
    const { container } = render(<ConfigEditor config={{ productId: 'BTC-USD', regime: {} }} regimeDefaults={REGIME_DEFAULTS} strategy="regime" />)
    const empty = [...container.querySelectorAll('fieldset input[type="number"], fieldset input[type="text"], fieldset select')]
      .filter(el => el.value === '' && el.id !== 'productId' && el.type !== 'hidden')
      .map(el => el.id || el.name || el.getAttribute('aria-label'))
    expect(container.querySelectorAll('fieldset input').length).toBeGreaterThan(40)
    expect(empty).toEqual([])
  })

  it('a saved 0 is shown as 0 rather than the default, and an untouched form cannot be saved', async () => {
    mockApi(['GET /api/presets/aggressiveness'], async (url, o = {}) => response(200, o.method ? {} : { presets }))
    render(<ConfigEditor config={{ productId: 'BTC-USD', regime: { harvestScale: 0, trendScale: 0 } }} regimeDefaults={REGIME_DEFAULTS} strategy="regime" />)
    expect(screen.getByLabelText('Trend Scale').value).toBe('0')
    const save = screen.getByRole('button', { name: /Save Configuration/ })
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(writes('PUT')).toHaveLength(0)
  })

  it('clearing a number field commits nothing (no coerced 0); a valid entry does', async () => {
    mockApi(['GET /api/presets/aggressiveness'], async (url, o = {}) => response(200, o.method ? {} : { presets }))
    render(<ConfigEditor config={{ productId: 'BTC-USD', regime: { minOrderSizeUsdc: 5 } }} strategy="regime" />)
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '' } })
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    const save = screen.getByRole('button', { name: /Save Configuration/ })
    expect(save.disabled).toBe(true)
    fireEvent.click(save)
    expect(writes('PUT')).toHaveLength(0)
    fireEvent.change(screen.getByLabelText('Min Order Size ($)'), { target: { value: '7' } })
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
  })
})
