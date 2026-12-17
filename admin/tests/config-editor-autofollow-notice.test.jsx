import React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import { renderFundConfig } from './fixtures/renderFundConfig'
import { mockApi } from './fixtures/vitestApi'

const NOTICE = 'Changing a preset setting turns Auto-follow off.'
const setup = (saved, regime) => {
  mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) =>
    Response.json(options.method ? { success: true, applied: true, config: { productId: 'BTC-USD', regime: saved } } : { presets: {} }))
  return renderFundConfig(render, { productId: 'BTC-USD', regime })
}
const edit = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const save = () => fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))

describe('Auto-follow notice in the config editor', () => {
  it('warns by the preset fields only while Auto-follow is on', async () => {
    await setup({}, { aggressivenessAutoFollow: true })
    expect(screen.getByText(NOTICE)).toBeTruthy()
  })

  it('shows no warning while Auto-follow is off', async () => {
    await setup({}, { aggressivenessAutoFollow: false })
    expect(screen.queryByText(NOTICE)).toBeNull()
  })

  it('toasts after a save that turned Auto-follow off', async () => {
    await setup({ aggressivenessAutoFollow: false, kFactor: 0.9 }, { aggressivenessAutoFollow: true, kFactor: 0.8 })
    edit('k Factor (ATR mult)', '0.9')
    save()
    expect(await screen.findByText('Auto-follow is now off.')).toBeTruthy()
  })

  it('shows nothing for a save of unrelated settings that leaves Auto-follow on', async () => {
    await setup({ aggressivenessAutoFollow: true, maxUsdcDeployed: 900 }, { aggressivenessAutoFollow: true, maxUsdcDeployed: 800 })
    edit('Max Deployed (USD)', '900')
    save()
    await screen.findByText('Settings saved.')
    expect(screen.queryByText('Auto-follow is now off.')).toBeNull()
  })

  it('shows nothing after an unrelated save when Auto-follow was turned off after the editor loaded', async () => {
    await setup({ aggressivenessAutoFollow: false, maxUsdcDeployed: 900 }, { aggressivenessAutoFollow: true, maxUsdcDeployed: 800 })
    edit('Max Deployed (USD)', '900')
    save()
    await screen.findByText('Settings saved.')
    expect(screen.queryByText('Auto-follow is now off.')).toBeNull()
  })
})
