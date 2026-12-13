import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis.jsx'
import ScorecardPanel from '../src/components/updown/ScorecardPanel.jsx'
import { jsonReply, mockApi, scorecardRoute } from './fixtures/vitestApi'

const render = (ui) => renderWithToasts(<BrowserRouter>{ui}</BrowserRouter>)

afterEach(() => { vi.restoreAllMocks() })

describe('Scorecard sample sizes', () => {
  it('shows how many predictions the Best Indicator rests on, and the hourly tooltip data', async () => {
    mockApi([scorecardRoute(7)], async (url) => {
      if (url.startsWith('/api/updown/scorecard-analysis')) {
        return jsonReply({
          summary: { predictions: 80, accuracy: 55, bestIndicator: 'rsi', bestIndicatorSamples: 60, worstIndicator: 'macd' },
          perpAccuracyOverTime: [
            { hour: '2026-11-23T10', accuracy: 60, correct: 3, total: 5 },
            { hour: '2026-11-23T11', accuracy: 50, correct: 2, total: 4 },
          ],
          catalog: { indicators: [], timeframes: [] },
        })
      }
      return jsonReply({})
    })
    // jsdom has no layout; charts only draw inside a sized box.
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(480)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(192)
    const { container } = render(<ScorecardAnalysis />)
    expect(await screen.findByText('n=60')).toBeTruthy()

    // Hovering the hourly point shows its percentage with correct/total, and the axis hour is labelled UTC.
    // The hourly fixture is the only chart on the page.
    await waitFor(() => expect(container.querySelectorAll('svg.cartesian-chart')).toHaveLength(1))
    fireEvent.mouseMove(container.querySelector('rect.overlay'), { clientX: 0, clientY: 20 })
    expect(container.querySelector('.chart-tooltip p').textContent).toBe('11-23 10:00 UTC')
    expect(container.querySelector('.chart-tooltip li').textContent).toBe('Accuracy : 60% (3/5)')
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
