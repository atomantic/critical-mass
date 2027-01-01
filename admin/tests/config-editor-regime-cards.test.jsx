import React from 'react'
import { createRequire } from 'node:module'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import { renderFundConfig } from './fixtures/renderFundConfig'
import { mockApi } from './fixtures/vitestApi'

const require = createRequire(import.meta.url)
const { REGIME_DEFAULTS } = require('../../src/config/config-utils')
const { validateAndSanitizeRegimeConfig } = require('../../src/config/config-validator')

const openTab = name => fireEvent.click(screen.getByRole('tab', { name }))
const setup = regime => {
  window.history.replaceState(null, '', '/')
  mockApi(['GET /api/presets/aggressiveness', 'PUT /api/coinbase/config'], async (url, options = {}) => Response.json(options.method ? { success: true, applied: true } : { presets: {} }))
  return renderFundConfig(render, { productId: 'BTC-USD', regime })
}
const save = async expected => {
  fireEvent.click(screen.getByRole('button', { name: /Save Configuration/ }))
  await screen.findByText('Settings saved.')
  const [, options] = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
  expect(JSON.parse(options.body)).toEqual(expected)
}

it('describes the ladder spacing, budget and rebuild behavior', async () => {
  await setup({ entryMode: 'ladder' })
  const spacing = within(screen.getByLabelText('Spacing Mode'))
  expect(spacing.getByRole('option', { name: 'Sqrt (denser near bottom)' }).value).toBe('sqrt')
  expect(spacing.getByRole('option', { name: 'Exponential (denser near top)' }).value).toBe('exponential')
  const banner = screen.getByText(/remaining budget.*Max Deployed.*available USD.*ATH-based floor.*Size Mode/i)
  expect(banner.textContent).toContain('Ladder orders stay in place during flash events.')
  expect(banner.textContent).toContain('The ladder rebuilds automatically after a cycle reset')
  expect(screen.getByText('Rebuild Ladder')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'About this engine' }))
  expect(screen.getByText('Regime & drawdown-scaled sizing')).toBeTruthy()
})

it('describes how regime risk, execution, health and take-profit settings are applied', async () => {
  await setup({ tpAutoManaged: true })
  const hintsByTab = [
    ['Risk & Safety', [
      ['Max Deployed (USD)', /open positions and pending buys/],
      ['Liquidity Factor Cap', /reactive size multiplier as price drops below average cost basis/],
    ]],
    ['Engine & Health', [
      ['Max Open Orders', /total open orders \(entries, ladder rungs, and take-profit sells\)/],
      ['Entry Max Retries', /post-only rejections and immediate post-only cancellations/],
      ['Stale Orders', /Enter SAFE mode if no order updates arrive for this long while orders are open/],
      ['Max REST Errors', /SAFE mode.*API errors exceed this count in a rolling 5-minute window/],
      ['Max Rate Limits', /SAFE mode.*rate-limit responses exceed this count in a rolling 5-minute window/],
    ]],
    ['Automation', [
      ['Eval Max Hours', /TP re-evaluation on the next completed take-profit sale/],
      ['Min Sample Size', /Minimum completed take-profit sales before TP auto-adjust/],
      ['TP Absolute Min %', /Lowest TP Min % that auto-management may set/],
      ['TP Absolute Max %', /Highest TP Max % that auto-management may set\. Larger bodies can still sell above it\./],
    ]],
  ]
  for (const [tabName, hints] of hintsByTab) {
    openTab(tabName)
    for (const [name, description] of hints) {
      expect(screen.getByRole('textbox', { name, description })).toBeTruthy()
    }
  }
})

it('describes candle-based sizing, flash cooldowns and both TP evaluation paths', async () => {
  await setup({ tpAutoManaged: true })
  expect(screen.getByRole('textbox', { name: 'TP Multiplier', description: /swing range of the last three 5-minute candles/ })).toBeTruthy()

  openTab('Engine & Health')
  for (const title of ['Regime Detection', 'Order Execution']) {
    const heading = screen.getByText(title)
    if (!heading.closest('details').open) fireEvent.click(heading)
  }
  expect(screen.getByRole('textbox', { name: 'Momentum Mult', description: /Candle momentum threshold.*amplified by trade imbalance/ })).toBeTruthy()
  expect(screen.getByRole('textbox', { name: 'Entry Offset (bps)', description: /below the current best bid/ })).toBeTruthy()

  openTab('Risk & Safety')
  const safety = screen.getByText('Safety & Tail Events')
  if (!safety.closest('details').open) fireEvent.click(safety)
  expect(screen.getByRole('textbox', { name: 'Flash Move Mult', description: /sharp price moves in either direction/ })).toBeTruthy()
  expect(screen.getByRole('textbox', { name: 'Flash Cooldown', description: /pauses additional buys in an active cycle.*first buy of a new cycle can still proceed/ })).toBeTruthy()

  openTab('Automation')
  expect(screen.getByText(/After at least .* completed take-profit sales, evaluates the TP range every .* sales or on the next completed sale/)).toBeTruthy()
  expect(screen.getByText(/Streaming volatility can also trigger adjustments every 30 minutes once 10 combined sale and volatility samples accumulate/)).toBeTruthy()
})

it('preserves zero values, input identity and partial numeric drafts through unrelated edits', async () => {
  await setup({ cautionScale: 0, trendScale: 0, holdbackRatio: 0, maxAssetExposure: 0,
    drawdownResetHours: 0, cycleResetHours: 0, entryOffsetBps: 0, entryOffsetUpBps: 0, entryOffsetDownBps: 0 })
  const zeroLabels = ['Caution Scale', 'Trend Scale', 'Holdback Ratio', 'Max BTC Exposure',
    'Drawdown Reset (hrs)', 'Cycle Reset (hrs)', 'Entry Offset (bps)', 'Entry Offset Up (bps)', 'Entry Offset Down (bps)']
  for (const label of zeroLabels) {
    const input = screen.getByLabelText(label)
    expect(input.value).toBe('0')
    fireEvent.blur(input)
    expect(input.value).toBe('0')
  }
  const partial = screen.getByLabelText('Base Size (USD)')
  partial.focus()
  fireEvent.change(partial, { target: { value: '0.' } })
  fireEvent.change(screen.getByLabelText('Max Open Orders'), { target: { value: '3' } })
  expect(screen.getByLabelText('Base Size (USD)')).toBe(partial)
  expect(document.activeElement).toBe(partial)
  expect(partial.value).toBe('0.')
  expect(partial.getAttribute('aria-invalid')).toBe('true')
  expect(screen.getByRole('button', { name: /Save Configuration/ }).disabled).toBe(true)

  // Complete partial decimal to a valid positive value (> 0) and save.
  fireEvent.change(partial, { target: { value: '1.' } })
  expect(partial.value).toBe('1.')
  expect(partial.getAttribute('aria-invalid')).toBeNull()
  await save({ regime: { baseSizeUsdc: 1, maxOpenOrders: 3 } })
  for (const label of zeroLabels) expect(screen.getByLabelText(label).value).toBe('0')
})

it('keeps reactive, ladder and auto-switch visibility with an edited-only payload', async () => {
  await setup({ entryMode: 'reactive', ladderAutoSwitch: false })
  expect(screen.queryByLabelText('Max ATH Drop %')).toBeNull()
  expect(screen.getByLabelText('Max Spread (bps)')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Entry Mode'), { target: { value: 'ladder' } })
  expect(screen.getByLabelText('Max ATH Drop %')).toBeTruthy()
  expect(screen.getByLabelText('Max Spread (bps)')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Entry Mode'), { target: { value: 'reactive' } })
  fireEvent.click(screen.getByLabelText('Auto-Switch on Vol'))
  expect(screen.getByLabelText('Auto-Switch Vol Mult')).toBeTruthy()
  expect(screen.getByLabelText('Max ATH Drop %')).toBeTruthy()
  expect(screen.getByLabelText('Max Spread (bps)')).toBeTruthy()
  await save({ regime: { ladderAutoSwitch: true } })
})

it('always shows celestial settings and keeps macro and TP auto-management conditional', async () => {
  await setup({ macroEnabled: false, celestialEnabled: false, tpAutoManaged: false })
  expect(screen.queryByLabelText('Update Interval')).toBeNull()
  expect(screen.queryByLabelText('Evaluation Cycles')).toBeNull()
  openTab('Engine & Health')
  expect(screen.queryByRole('switch', { name: 'Enable Celestial Bodies' })).toBeNull()
  expect(screen.getByLabelText('Max Celestial Bodies')).toBeTruthy()
  expect(screen.getByText(/Higher tiers have wider TP targets/)).toBeTruthy()
  openTab('Automation')
  const macro = screen.getByText('Macro Regime (Multi-Timeframe)')
  if (!macro.closest('details').open) fireEvent.click(macro)
  fireEvent.click(screen.getByRole('switch', { name: 'Enable Macro Regime' }))
  fireEvent.click(screen.getByRole('switch', { name: 'Enable Auto-Management' }))
  expect(screen.getByLabelText('Update Interval')).toBeTruthy()
  expect(screen.getByLabelText('Evaluation Cycles')).toBeTruthy()
  await save({ regime: { macroEnabled: true, tpAutoManaged: true } })
})

it('saves size auto-management changes as validated regime diffs', async () => {
  await setup({ baseSizeUsdc: 75 })
  openTab('Automation')
  const heading = screen.getByRole('heading', { name: 'Size Auto-Management' })
  expect(heading.parentElement.previousElementSibling).toBe(screen.getByRole('heading', { name: 'TP Auto-Management' }).parentElement)
  const card = within(heading.parentElement)
  const enable = card.getByRole('switch', { name: 'Enable Size Auto-Management' })
  const cycleSwitch = { name: 'Auto-Adjust Max Cycle Buys' }
  expect(enable.getAttribute('aria-checked')).toBe('false')
  expect(card.queryByLabelText('Evaluation Cycles')).toBeNull()
  expect(card.queryByRole('switch', cycleSwitch)).toBeNull()

  fireEvent.click(enable)
  expect(enable.getAttribute('aria-checked')).toBe('true')
  expect(card.getByLabelText('Target Utilization').value).toBe(String(REGIME_DEFAULTS.sizeTargetUtilization))
  expect(card.queryByLabelText('Min Auto Cycle Buys')).toBeNull()
  const autoCycleBuys = card.getByRole('switch', cycleSwitch)
  expect(autoCycleBuys.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(autoCycleBuys)

  const edits = [
    ['Evaluation Cycles', 'sizeEvaluationCycles', 8],
    ['Eval Max Hours', 'sizeEvaluationMaxHours', 36],
    ['Min Sample Size', 'sizeMinSampleSize', 6],
    ['Target Utilization', 'sizeTargetUtilization', 0.85],
    ['Max Change %', 'sizeMaxChangePercent', 15],
    ['Min Base Size (USD)', 'sizeAbsoluteMinBase', 20],
    ['Max Base Size (USD)', 'sizeAbsoluteMaxBase', 250],
    ['Min Auto Cycle Buys', 'sizeMinCycleBuys', 12],
    ['Max Auto Cycle Buys', 'sizeMaxCycleBuys', 40],
  ]
  for (const [label, , value] of edits) {
    fireEvent.change(card.getByLabelText(label), { target: { value: String(value) } })
  }
  const writeConfig = async (expected) => {
    const button = screen.getByRole('button', { name: 'Save Configuration' })
    fireEvent.click(button)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save Configuration' })).toBeNull())
    const [url, options] = fetch.mock.calls.filter(([, options]) => options?.method === 'PUT').at(-1)
    expect(url).toBe('/api/coinbase/config')
    const payload = JSON.parse(options.body)
    expect(payload).toEqual({ regime: expected })
    expect(validateAndSanitizeRegimeConfig(payload.regime, REGIME_DEFAULTS)).toMatchObject({
      valid: true, droppedKeys: [], value: expected,
    })
  }
  await writeConfig({ sizeAutoManaged: true, sizeAutoCycleBuys: true,
    ...Object.fromEntries(edits.map(([, key, value]) => [key, value])) })

  fireEvent.click(autoCycleBuys)
  expect(card.queryByLabelText('Min Auto Cycle Buys')).toBeNull()
  fireEvent.click(autoCycleBuys)
  expect(card.getByLabelText('Min Auto Cycle Buys').value).toBe('12')

  fireEvent.click(enable)
  expect(card.queryByLabelText('Evaluation Cycles')).toBeNull()
  expect(card.queryByRole('switch', cycleSwitch)).toBeNull()
  await writeConfig({ sizeAutoManaged: false })
})

it('saves Long-Term Bias and Cash Pacing edits from the shared defaults', async () => {
  await setup({ macroEnabled: true })
  openTab('Automation')
  const heading = screen.getByText('Macro Regime (Multi-Timeframe)')
  const card = heading.closest('details')
  if (!card.open) fireEvent.click(heading)
  const bias = screen.getByRole('switch', { name: 'Long-Term Bias' })
  const auto = screen.getByRole('switch', { name: 'Cash Pacing' })
  expect(bias.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(bias)
  fireEvent.click(auto)
  fireEvent.click(bias)
  // The retired multiplier and governor fields are gone with Cash Pacing on.
  expect(screen.queryByLabelText('Auto Aggressiveness Min Multiplier')).toBeNull()
  expect(screen.queryByLabelText('Auto Aggressiveness Governor Start')).toBeNull()
  const edit = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
  edit('Long-Term Lookback Days', '480')
  expect(screen.getByLabelText('Long-Term Update Interval unit').value).toBe('min')
  edit('Long-Term Update Interval', '90')
  expect(screen.getByText('4 changed from default')).toBeTruthy()
  await save({ regime: {
    longTermBiasEnabled: true, longTermLookbackDays: 480, longTermUpdateIntervalMs: 5400000,
    cashPacingEnabled: true,
  } })
})

it.each(['save', 'toggle'])('disables every extracted fund control while a %s is pending', async action => {
  let finish
  mockApi([
    'GET /api/presets/aggressiveness',
    'PUT /api/coinbase/config',
  ], (url, options = {}) => {
    if (!options.method) return Promise.resolve(Response.json({ presets: {} }))
    const { promise, resolve } = Promise.withResolvers()
    finish = () => resolve(Response.json({ success: true, applied: true }))
    return promise
  })
  await renderFundConfig(render, { productId: 'BTC-USD', regime: { macroEnabled: true, tpAutoManaged: true, entryMode: 'ladder' } })
  if (action === 'save') fireEvent.change(screen.getByLabelText('Max Open Orders'), { target: { value: '9' } })
  fireEvent.click(action === 'save' ? screen.getByRole('button', { name: /Save Configuration/ }) : screen.getByRole('switch', { name: 'Dry Run' }))
  const fieldset = screen.getByLabelText('Product ID').closest('fieldset')
  expect(fieldset.disabled).toBe(true)
  const controls = [...fieldset.querySelectorAll('input, select, button')]
  expect(controls.length).toBeGreaterThan(50)
  for (const control of controls) expect(control.matches(':disabled')).toBe(true)
  await act(async () => finish())
  expect(fieldset.disabled).toBe(false)
  for (const control of controls) expect(control.matches(':disabled')).toBe(false)
})

it('shows what Minimum Buy can cost while it is on, following the draft, and saves all four settings', async () => {
  await setup({})
  const cost = () => screen.queryByText(/is up to .* a day/)
  expect(cost()).toBeNull()
  fireEvent.click(screen.getByRole('switch', { name: 'Minimum Buy' }))
  expect(cost().textContent).toBe('$100 every hour is up to $2,400 a day, plus fees.')

  const amount = screen.getByLabelText('Minimum Buy Amount (USD)')
  // An empty field is not committed to the draft, so the note keeps the last amount.
  fireEvent.change(amount, { target: { value: '' } })
  expect(cost().textContent).toBe('$100 every hour is up to $2,400 a day, plus fees.')
  fireEvent.change(amount, { target: { value: '0' } })
  expect(cost()).toBeNull()
  expect(screen.queryByText(/NaN/)).toBeNull()
  fireEvent.change(amount, { target: { value: '50' } })
  fireEvent.change(screen.getByLabelText('Minimum Buy Interval'), { target: { value: '30' } })
  expect(cost().textContent).toBe('$50 every 30min is up to $2,400 a day, plus fees.')
  fireEvent.change(screen.getByLabelText('Daily Buy Limit (USD)'), { target: { value: '1000' } })
  expect(screen.getByText('The Daily Buy Limit of $1,000 is lower, so buying waits once that much is unsold.')).toBeTruthy()

  const regime = { minBuyEnabled: true, minBuyUsdc: 50, minBuyIntervalMs: 1_800_000, dailyBuyLimitUsdc: 1000 }
  await save({ regime })
  expect(validateAndSanitizeRegimeConfig(regime, REGIME_DEFAULTS)).toMatchObject({ valid: true, droppedKeys: [], value: regime })
})

it('separates Daily Buy Limit into Risk Caps, hides disabled Minimum Buy fields, and warns in ladder mode', async () => {
  await setup({ minBuyEnabled: false, entryMode: 'reactive' })

  const volatilityHeading = screen.getByRole('heading', { name: 'Volatility Clock' })
  const volatilityCard = within(volatilityHeading.parentElement)
  const controlsWhenOff = volatilityHeading.parentElement.querySelectorAll('input, button[role="switch"]')
  // Product ID + 7 volatility fields (2 duration fields have 2 controls? Check by field labels)
  expect(volatilityCard.queryByLabelText('Minimum Buy Amount (USD)')).toBeNull()
  expect(volatilityCard.queryByLabelText('Minimum Buy Interval')).toBeNull()
  expect(volatilityCard.queryByLabelText('Daily Buy Limit (USD)')).toBeNull()
  expect(volatilityCard.queryByText('Paused in Ladder mode')).toBeNull()
  expect(volatilityCard.queryByText('Minimum Buy is paused while Entry Mode is set to Ladder.')).toBeNull()

  // Exactly 9 controls in VolatilityClockCard when minBuyEnabled is false:
  // Product ID, Base Size, k Factor, ATR Period, Min Interval, Max Interval,
  // Min Gap From Open Positions %, Wait Unless Last Buy Sold, Minimum Buy toggle.
  // Duration inputs render a numeric input + unit <select>, so count primary labeled controls:
  expect(controlsWhenOff).toHaveLength(9)

  // Toggling Minimum Buy on immediately reveals Minimum Buy Amount and Minimum Buy Interval.
  fireEvent.click(volatilityCard.getByRole('switch', { name: 'Minimum Buy' }))
  expect(volatilityCard.getByLabelText('Minimum Buy Amount (USD)')).toBeTruthy()
  expect(volatilityCard.getByLabelText('Minimum Buy Interval')).toBeTruthy()

  // Switching to Ladder mode shows the inline pause notice and pill in VolatilityClockCard.
  fireEvent.change(screen.getByLabelText('Entry Mode'), { target: { value: 'ladder' } })
  expect(volatilityCard.getByText('Paused in Ladder mode')).toBeTruthy()
  expect(volatilityCard.getByText('Minimum Buy is paused while Entry Mode is set to Ladder.')).toBeTruthy()

  // Daily Buy Limit lives inside RiskCapsCard on the Risk & Safety tab.
  openTab('Risk & Safety')
  const riskCapsCard = within(screen.getByRole('heading', { name: 'Risk Caps' }).parentElement)
  expect(riskCapsCard.getByLabelText('Daily Buy Limit (USD)')).toBeTruthy()

  // Search filtering finds Daily Buy Limit under Risk & Safety · Risk Caps.
  fireEvent.change(screen.getByRole('searchbox', { name: 'Filter settings' }), { target: { value: 'Daily Buy Limit' } })
  expect(screen.getByRole('heading', { name: 'Risk & Safety · Risk Caps' })).toBeTruthy()
  expect(screen.getByLabelText('Daily Buy Limit (USD)')).toBeTruthy()
})

it('returns keyboard focus to the Filter settings input when the search results Clear filter button runs', async () => {
  await setup({ entryMode: 'ladder' })
  const searchbox = screen.getByRole('searchbox', { name: 'Filter settings' })
  fireEvent.change(searchbox, { target: { value: 'Daily Buy Limit' } })
  fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }))
  expect(searchbox.value).toBe('')
  expect(screen.queryByRole('button', { name: 'Clear filter' })).toBeNull()
  expect(document.activeElement).toBe(searchbox)
})
