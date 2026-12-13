import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ScorecardPanel from '../src/components/updown/ScorecardPanel.jsx'

const post = vi.hoisted(() => vi.fn())
vi.mock('../src/utils/apiClient', async importOriginal => ({ ...await importOriginal(), apiPost: post }))

const perp = (over = {}) => ({ totalPnl: 120, realizedPnl: 120, rounds: 3, contracts: 0, ...over })

it('offers a perp reset next to the pre-cost note and reloads after it', async () => {
  post.mockResolvedValue({ ok: true, data: {} })
  const onPerpReset = vi.fn()
  render(<ScorecardPanel scorecard={{}} perp={perp({ hasLegacyRealizedPnl: true })} onPerpReset={onPerpReset} />)
  expect(screen.getByText('Perp P&L includes pre-cost history')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reset book' }))
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('perp')
  fireEvent.click(Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Reset book'))
  await vi.waitFor(() => expect(onPerpReset).toHaveBeenCalled())
  expect(post).toHaveBeenCalledWith('/api/updown/paper/reset', { book: 'perp' })
})

it('shows no reset when the perp book has no pre-cost history', () => {
  render(<ScorecardPanel scorecard={{}} perp={perp()} />)
  expect(screen.queryByRole('button', { name: 'Reset book' })).toBeNull()
})

it('shows one result line per setup', () => {
  const bySource = { 'flush-setup': { rounds: 2, wins: 1, net: -3.5 }, unknown: { rounds: 1, wins: 1, net: 4 } }
  render(<ScorecardPanel scorecard={{}} perp={perp({ bySource })} />)
  expect(screen.getByTestId('setup-flush-setup').textContent).toContain('Flush setup2 rounds · 1W')
  expect(screen.getByTestId('setup-unknown').textContent).toContain('Unknown setup')
})

it('shows UP-call indicator accuracy and no adaptive weights, even from an older payload', () => {
  const scorecard = {
    totalEvaluated: 40,
    byIndicator: { rsi: { accuracy: 62, predictions: 40 } },
    // Fields an older gateway still sends.
    trainingByIndicator: { rsi: { accuracy: 44.25, predictions: 600 } },
    adaptiveWeights: { rsi: 0.05 },
  }
  render(<ScorecardPanel scorecard={scorecard} perp={perp()} />)
  expect(screen.getByText(/UP calls, strength-weighted/)).toBeTruthy()
  expect(screen.queryByText(/Adaptive Weights/)).toBeNull()
  expect(screen.queryByTestId('training-rsi')).toBeNull()
})

it('shows each window against its base rate with the entry count', () => {
  const scorecard = { totalEvaluated: 32, byWindow: {
    '1h': { accuracy: 26.2, correct: 8, total: 32, baseline: 24.9 },
    '1m': { accuracy: null, correct: 0, total: 0, baseline: 25.4 },
  } }
  render(<ScorecardPanel scorecard={scorecard} perp={perp()} />)
  expect(screen.getByText('UP 26% vs base 25% · 32 entries')).toBeTruthy()
  expect(screen.getByText('UP --- vs base 25% · 0 entries')).toBeTruthy()
})
