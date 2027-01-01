import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderFundConfig } from './fixtures/renderFundConfig'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'


const button = name => screen.getByRole('button', { name })
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const saveRoute = 'PUT /api/coinbase/config?pair=BTC-USDC'

async function renderConfig(config, routes = {}) {
  const api = mockApi({ 'GET /api/presets/aggressiveness': { presets: {} }, ...routes })
  await renderFundConfig(render, config, { pair: 'BTC-USDC' })
  return api.calls
}

for (const entryMode of ['reactive', 'ladder']) {
  it(`omits the unavailable depth notice and depth fields for ${entryMode} without writing depth keys`, async () => {
    const config = { productId: 'BTC-USDC', regime: { enabled: true, entryMode, minDepthUsdc: 4321, depthPauseMs: 12345,
      maxSpreadBps: 40, spreadPauseMs: 7000, flashMoveMult: 2, flashCooldownMs: 8000, cancelEntriesOnFlash: false } }
    const calls = await renderConfig(config, entryMode === 'reactive' ? { [saveRoute]: { success: true, applied: true } } : {})
    fireEvent.click(screen.getByRole('tab', { name: /Risk & Safety/ }))
    expect(screen.queryByText(/Depth-based entry protection is unavailable in this build/)).toBeNull()
    expect(screen.queryByLabelText(/Min Depth \(USDC\)|Depth Pause \(ms\)/)).toBeNull()
    if (entryMode === 'ladder') {
      expect(screen.getByText(/Ladder rungs ignore these\. They still apply to single orders/)).toBeTruthy()
      expect(screen.getByLabelText('Max Spread (bps)')).toBeTruthy()
      expect(screen.getByLabelText('Flash Move Mult')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Save Configuration' })).toBeNull()
      expect(calls.every(call => call.method === 'GET')).toBe(true)
      return
    }
    change('Max Spread (bps)', '35')
    change('Flash Move Mult', '4')
    fireEvent.click(button('Save Configuration'))
    await screen.findByText('Settings saved.')
    expect(await calls.find(call => call.method === 'PUT').json()).toEqual({ regime: { maxSpreadBps: 35, flashMoveMult: 4 } })
    expect(config.regime.minDepthUsdc).toBe(4321)
  })
}

it.each([
  ['omits untouched engine-owned values such as maxUsdcDeployed', /^Base Size/, '75', { baseSizeUsdc: 75 }],
  ['still sends maxUsdcDeployed when the operator edits it', /^Max Deployed/, '1500', { maxUsdcDeployed: 1500 }],
])('%s', async (_name, label, value, patch) => {
  const config = { productId: 'BTC-USDC', dryRun: false, regime: { enabled: true, entryMode: 'reactive', baseSizeUsdc: 50, maxUsdcDeployed: 1000 } }
  const calls = await renderConfig(config, { [saveRoute]: { success: true, applied: true } })
  change(label, value)
  fireEvent.click(button('Save Configuration'))
  await screen.findByText('Settings saved.')
  expect(await calls.find(call => call.method === 'PUT').json()).toEqual({ regime: patch })
})

it('hides the unreachable notification toggle and excludes it from ordinary saves', async () => {
  const config = { enabled: true, telegram: { botToken: 'masked', chatId: 'fixture' }, quietHours: { enabled: false },
    events: { depth_pause: false, spread_pause: true, flash_move: false } }
  fakeRealtime({ shared: true })
  const { calls } = mockApi({
    'GET /api/notifications/config': config,
    'GET /api/notifications/stats': {},
    'PUT /api/notifications/config': undefined,
  })
  await act(async () => { render(<NotificationsConfig />) })
  expect(screen.queryByText(/Depth Pause/)).toBeNull()
  expect(screen.getByText('Spread Pause')).toBeTruthy()
  expect(screen.getByText('Flash Moves')).toBeTruthy()
  change('Batch Window', '6')
  await act(async () => { fireEvent.click(button('Save')) })
  const { events } = await calls.find(call => call.method === 'PUT').json()
  expect(events).not.toHaveProperty('depth_pause')
  expect(events.spread_pause).toBe(true)
  expect(events.flash_move).toBe(false)
  expect(config.events.depth_pause).toBe(false)
})
