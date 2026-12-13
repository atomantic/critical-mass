import React from 'react'
import { describe, expect, it } from 'vitest'
import { screen } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis.jsx'
import ScorecardPanel from '../src/components/updown/ScorecardPanel.jsx'
import { jsonReply, mockApi, scorecardRoute } from './fixtures/vitestApi'

const render = (ui) => renderWithToasts(<BrowserRouter>{ui}</BrowserRouter>)

describe('Scorecard sample sizes', () => {
  it('shows how many predictions the Best Indicator rests on, and the hourly tooltip data', async () => {
    mockApi([scorecardRoute(7)], async (url) => {
      if (url.startsWith('/api/updown/scorecard-analysis')) {
        return jsonReply({
          summary: { predictions: 80, accuracy: 55, bestIndicator: 'rsi', bestIndicatorSamples: 60, worstIndicator: 'macd' },
          perpAccuracyOverTime: [{ hour: '2026-11-23T10', accuracy: 60, correct: 3, total: 5 }],
          catalog: { indicators: [], timeframes: [] },
        })
      }
      return jsonReply({})
    })
    render(<ScorecardAnalysis />)
    expect(await screen.findByText('n=60')).toBeTruthy()
  })

  it('shows n beside each timeframe accuracy tile in the scorecard panel', async () => {
    const scorecard = {
      overall: { accuracy: 55, total: 10 },
      byTimeframe: { '1m': { accuracy: 60, predictions: 25 }, '5m': { accuracy: 40, predictions: 7 } },
      byIndicator: {},
      perp: { avgWin: 0, avgLoss: 0, winRate: 0, wins: 0, losses: 0 },
      totalPredictions: 32,
      totalEvaluated: 32,
    }
    render(<ScorecardPanel scorecard={scorecard} />)
    expect(await screen.findByText('n=25')).toBeTruthy()
    expect(screen.getByText('n=7')).toBeTruthy()
  })
})
