import React from 'react'
import { expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import DrawdownPausedBanner from '../src/components/regime/DrawdownPausedBanner'
import RegimeField from '../src/components/config/RegimeField'
import { REGIME_FIELDS } from '../../shared/regime-fields.mjs'

const buysText = (cycleResetHours) => render(
  <BuysPausedBanner buysPaused cycleBuys={5} maxCycleBuys={5} cycleResetHours={cycleResetHours} isRunning={false} />,
).container.textContent

const drawdownText = (props) => render(
  <DrawdownPausedBanner isDrawdownPaused currentDrawdownPercent={25} maxDrawdownPercent={20} onRequestResume={vi.fn()} {...props} />,
).container.textContent

it('names the cycle buy-limit reset time only when it is on', () => {
  expect(buysText(72)).toContain('resets after 72h at the limit (only while no other cap or pause is blocking buys)')
  expect(buysText(0)).toContain('until a take-profit closes the cycle. Existing')
})

it('describes how a drawdown pause ends, with and without a reset time', () => {
  expect(drawdownText({ drawdownResetHours: 72 })).toContain('falls below half the limit (10%), 72h pass or you press Resume')
  expect(drawdownText({ drawdownResetHours: 0 })).toContain('falls below half the limit (10%) or you press Resume')
  expect(drawdownText({ drawdownResetHours: 72, equityDepleted: true })).toContain('also clears if drawdown recovers below half the limit (10%)')
})

it('shows duration limits with units and no runtime ceiling', () => {
  const field = REGIME_FIELDS.find(f => f.key === 'minIntervalMs')
  const text = render(<RegimeField field={field} value={field.default} onChange={vi.fn()} />).container.textContent
  expect(text).toContain('Use 1 s or more.')
  expect(text).not.toContain('2147483647')
})
