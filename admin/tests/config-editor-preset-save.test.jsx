import React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import AggressivenessPresets from '../src/components/AggressivenessPresets'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { deferred } from './fixtures/deferred'


const initialPresets = {
  conservative: { kFactor: 0.8, minIntervalMs: 120000 },
  moderate: { kFactor: 1 },
  aggressive: { kFactor: 1.2 },
  maximum: { kFactor: 1.4 },
}
const response = (status, body) => jsonReply(body, status)
const editConservativeFactor = () => {
  fireEvent.change(screen.getByLabelText('Conservative k Factor'), { target: { value: '1.1' } })
}

describe('Global preset save lifecycle', () => {
  it('locks preset controls while saving and adopts the confirmed snapshot on success', async () => {
    const save = deferred()
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/presets/aggressiveness') && options.method === 'GET') return response(200, { presets: initialPresets })
      if (String(url).includes('/presets/aggressiveness')) return save.promise
      return response(200, {})
    })
    mockApi([
      'GET /api/presets/aggressiveness',
      'PUT /api/presets/aggressiveness',
    ], fetchMock)
    render(<AggressivenessPresets />)

    await screen.findByLabelText('Conservative k Factor')
    editConservativeFactor()
    const presetControls = within(screen.getByRole('region', { name: 'Global presets' }))
    const duration = presetControls.getByLabelText('Conservative Min Interval')
    expect(duration.value).toBe('2')
    expect(presetControls.getByLabelText('Conservative Min Interval unit').value).toBe('min')
    fireEvent.change(duration, { target: { value: '1.5' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Presets/ }))

    const factor = screen.getByLabelText('Conservative k Factor')
    expect(factor.matches(':disabled')).toBe(true)
    // The input is disabled by its fieldset, so its own disabled property is
    // already false while the save is still pending.
    expect(factor.disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Discard' }).matches(':disabled')).toBe(true)
    const savingBtn = screen.getByRole('button', { name: 'Save Presets' })
    expect(savingBtn.getAttribute('aria-disabled')).toBe('true')
    expect(savingBtn.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(savingBtn)
    expect(fetchMock.mock.calls.filter(([url, options]) => String(url).includes('/presets/aggressiveness') && options.method === 'PUT')).toHaveLength(1)

    const request = fetchMock.mock.calls.find(([url, options]) => String(url).includes('/presets/aggressiveness') && options.method === 'PUT')
    const confirmed = { ...initialPresets, conservative: { kFactor: 1.1, minIntervalMs: 90000 } }
    expect(JSON.parse(request[1].body)).toEqual({ conservative: { kFactor: 1.1, minIntervalMs: 90000 } })
    save.resolve(response(200, { presets: confirmed }))
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Save Presets' })).toBeNull()
      expect(screen.getByLabelText('Conservative k Factor').matches(':disabled')).toBe(false)
    })
    expect(screen.getByLabelText('Conservative k Factor').value).toBe('1.1')
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
  })

  it('preserves a rejected draft, leaves it dirty, and allows retry after pending ends', async () => {
    const save = deferred()
    let requests = 0
    mockApi(['GET /api/presets/aggressiveness', 'PUT /api/presets/aggressiveness'], async (url, options = {}) => {
      if (String(url).includes('/presets/aggressiveness') && options.method === 'GET') return response(200, { presets: initialPresets })
      if (String(url).includes('/presets/aggressiveness')) {
        requests += 1
        return requests === 1 ? save.promise : response(200, { presets: { ...initialPresets, conservative: { kFactor: 1.1 } } })
      }
      return response(200, {})
    })
    render(<AggressivenessPresets />)

    await screen.findByLabelText('Conservative k Factor')
    editConservativeFactor()
    fireEvent.click(screen.getByRole('button', { name: /Save Presets/ }))
    save.resolve(response(400, { errors: ['moderate.minIntervalMs must not exceed maxIntervalMs', 'invalid preset'] }))

    await screen.findByText('Moderate — Min Interval must not exceed Max Interval; invalid preset')
    expect(screen.getByLabelText('Conservative k Factor').value).toBe('1.1')
    expect(screen.getByRole('button', { name: /Save Presets/ }).disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Discard' }).matches(':disabled')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: /Save Presets/ }))
    await waitFor(() => expect(requests).toBe(2))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Presets' })).toBeNull())
    expect(screen.getByLabelText('Conservative k Factor').value).toBe('1.1')
  })
})
