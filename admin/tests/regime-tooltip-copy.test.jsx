import React from 'react'
import { render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MacroRegimeCard } from '../src/components/config/RegimeConfigCards'
import LongTermBiasPanel from '../src/components/regime/LongTermBiasPanel'
import { CONFIG_TOOLTIPS, RECOMMENDED_AGGRESSIVENESS_TOOLTIP, REGIME_TOOLTIPS } from '../src/components/regime/regimeTooltips'

afterEach(() => {
  sessionStorage.clear()
})

it('explains the recommendation, Auto-follow and Cash Pacing in plain words', () => {
  const { container } = render(RECOMMENDED_AGGRESSIVENESS_TOOLTIP)
  expect(container.textContent).toContain('Auto-follow Recommendation applies the level for you')
  expect(container.textContent).toContain('Aggressive and Maximum are never slowed, even in a downtrend')
  expect(container.textContent).toContain('depression score is shown for information only')
  expect(container.textContent).not.toMatch(/governor|Auto Aggressiveness/i)
})

it('scopes the Macro Regime timeframes and describes the configurable defaults', () => {
  const { container } = render(REGIME_TOOLTIPS.macro)
  expect(container.textContent).toContain('200h hourly EMAs and a 20-day daily EMA')
  expect(container.textContent).toContain('Long-Term Bias compares the current price with months or years of daily candle history')
  for (const multiplier of ['1.3x', '0.7x', '0.4x']) {
    expect(container.textContent).toContain(`Defaults to ${multiplier} size`)
  }
  expect(container.textContent).toContain('Each fund can configure size, TP, and offset')
  expect(container.textContent).toContain('A size multiplier of 0 pauses new automatic entries')
})

it('explains how to enable volatility-based Ladder switching', () => {
  const { container } = render(REGIME_TOOLTIPS.entryMode)
  expect(container.textContent).toContain('only when Auto-Switch on Vol is enabled (off by default)')
  expect(container.textContent).toContain('baseline (default 2.0x)')
})

it('describes the total Celestial Body cap and how new fills merge at capacity', () => {
  const { container } = render(REGIME_TOOLTIPS.entryStatus)
  expect(container.textContent).toContain('Celestial bodies share one cap across all tiers')
  expect(container.textContent).toContain('At the cap, new buy fills merge into an existing body')
})

it('describes the inputs to the base size and take-profit optimizers', () => {
  expect(CONFIG_TOOLTIPS.baseSize).toContain('completed cycles and fund equity')
  expect(CONFIG_TOOLTIPS.tpRange).toContain('completed take-profit sales and streaming volatility samples')
  expect(CONFIG_TOOLTIPS.tpRange).toContain('for the smallest bodies. Larger bodies multiply the range. Manual and recovery targets ignore it.')
  expect(CONFIG_TOOLTIPS.baseSize).toContain('Live trading only, and only while no other fund on this exchange uses the same quote currency.')
})

it('describes the best-bid offset and configurable Harvest Scale', () => {
  expect(CONFIG_TOOLTIPS.entryOffset).toContain('below the current best bid')
  const { container } = render(REGIME_TOOLTIPS.micro)
  expect(container.textContent).toMatch(/HARVEST.*uses Harvest Scale \(default 1\.0x\)/)
})

it('describes ladder behavior for base size, regime scales, daily limit and entry status', () => {
  expect(CONFIG_TOOLTIPS.baseSize).toContain('in a ladder it sets how many rungs the budget is split into')
  expect(CONFIG_TOOLTIPS.cautionScale).toContain('Lower values = more cautious sizing when markets are volatile. Ladders are not resized.')
  expect(CONFIG_TOOLTIPS.trendScale).toContain('0 = no buys in TREND. Ladders are not resized.')
  expect(CONFIG_TOOLTIPS.dailyBuyLimit).toContain('Ladder buys count toward it, but a ladder is not stopped by it (0 = off).')
  const { container } = render(REGIME_TOOLTIPS.entryStatus)
  expect(container.textContent).toContain('in TREND, single orders continue at Trend Scale × base size (ladders are not resized); a Trend Scale of 0 blocks all entries')
})

it('advises a manual preset switch even while Cash Pacing is on', () => {
  const addToast = vi.fn()
  const config = { aggressiveness: 'moderate', cashPacingEnabled: true }
  const presets = { moderate: { kFactor: 2 }, aggressive: { kFactor: 3 }, conservative: { kFactor: 4 } }
  const aggressiveness = {
    active: true, used: 0.2, pacing: { enabled: true, multiplier: 1, ladderShare: 1 },
    recommendation: { level: 'aggressive', reason: 'Aggressive: the long-term trend is up' },
    advisory: { id: 'stable', currentLevel: 'moderate', suggestedLevel: 'aggressive', hours: 6 },
  }

  render(<LongTermBiasPanel exchange="gemini" config={config} presets={presets} aggressiveness={aggressiveness} addToast={addToast} />)

  expect(screen.getByText('Using cash freely')).toBeTruthy()
  expect(addToast).toHaveBeenCalledWith(expect.objectContaining({
    message: expect.stringContaining('Apply the suggestion manually to switch presets.'),
  }))
})

it('explains that the suggestion delay controls advisories beside the Cash Pacing setting', () => {
  const regimeConfig = { macroEnabled: true, cashPacingEnabled: true }
  const defaults = {}
  render(<MacroRegimeCard
    regimeConfig={regimeConfig} defaults={defaults}
    handleRegimeChange={vi.fn()} disclosure={{ regimeConfig, baseline: {}, defaults }}
  />)

  expect(screen.getByText('How long the recommended level must differ from the current level before an advisory (0.01–720). Advisories never switch presets automatically.')).toBeTruthy()
  expect(screen.getByText('Unless the long-term trend is up, make buys smaller, then less frequent, as cash runs low. Aggressive and Maximum are never slowed, even in a downtrend.')).toBeTruthy()
})
