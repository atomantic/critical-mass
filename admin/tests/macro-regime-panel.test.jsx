import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import MacroRegimePanel from '../src/components/regime/MacroRegimePanel'

afterEach(cleanup)

const config = {
  macroEnabled: true,
  macroAccumulationSizeMult: 1.3,
  macroAccumulationTpMult: 0.85,
  macroAccumulationOffsetMult: 0.8,
  macroMarkupSizeMult: 0.7,
  macroMarkupTpMult: 1.3,
  macroMarkupOffsetMult: 1.2,
  macroDeclineSizeMult: 0.4,
  macroDeclineTpMult: 0.7,
  macroDeclineOffsetMult: 1.5,
}

it.each([
  ['ACCUMULATION', ['1.3x', '0.85x', '0.8x']],
  ['MARKUP', ['0.7x', '1.3x', '1.2x']],
  ['DECLINE', ['0.4x', '0.7x', '1.5x']],
])('shows configured multipliers for fresh %s data', (mode, expected) => {
  render(<MacroRegimePanel config={config} macro={{ mode, stale: false, score: 50 }} />)
  expect(screen.queryByRole('status')).toBeNull()
  for (const value of expected) expect(screen.getByText(value)).toBeTruthy()
})

it.each(['ACCUMULATION', 'MARKUP', 'DECLINE'])('shows neutral values and a stale indicator for stale %s data', (mode) => {
  render(<MacroRegimePanel config={config} macro={{ mode, stale: true, score: 50 }} />)
  expect(screen.getByRole('status').textContent).toBe('Stale (neutral 1.0x)')
  expect(screen.getAllByText('1x')).toHaveLength(3)
  for (const value of ['1.3x', '0.85x', '0.8x', '0.7x', '1.2x', '0.4x', '1.5x']) {
    expect(screen.queryByText(value)).toBeNull()
  }
})
