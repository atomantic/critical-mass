import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import ScrollableTableRegion from '../src/components/ui/ScrollableTableRegion'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis'
import TradeHistory from '../src/components/updown/TradeHistory'
import { BrowserRouter } from '../src/lib/router'
import { renderWithToasts } from './renderWithToasts'
import { mockApi } from './fixtures/vitestApi'

describe('ScrollableTableRegion', () => {
  it('renders a focusable named region with overflow-x-auto and focus-visible outline', () => {
    render(
      <ScrollableTableRegion aria-label="Sample data table" className="max-h-96">
        <table><tbody><tr><td>Cell</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Sample data table' })
    expect(region.tabIndex).toBe(0)
    expect(region.className).toContain('overflow-x-auto')
    expect(region.className).toContain('focus-visible:outline-2')
    expect(region.className).toContain('max-h-96')
    expect(region.querySelector('table')).toBeTruthy()
  })

  it('supports aria-labelledby and scrolls horizontally on ArrowLeft/ArrowRight', () => {
    render(
      <>
        <h2 id="table-heading">Metrics Table</h2>
        <ScrollableTableRegion aria-labelledby="table-heading">
          <table><tbody><tr><td>Value</td></tr></tbody></table>
        </ScrollableTableRegion>
      </>
    )
    const region = screen.getByRole('region', { name: 'Metrics Table' })
    region.scrollLeft = 80

    expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
    expect(region.scrollLeft).toBe(120)

    expect(fireEvent.keyDown(region, { key: 'ArrowLeft' })).toBe(false)
    expect(region.scrollLeft).toBe(80)

    // Non-arrow keys and modifier combos are left untouched.
    expect(fireEvent.keyDown(region, { key: 'Tab' })).toBe(true)
    expect(fireEvent.keyDown(region, { key: 'ArrowRight', altKey: true })).toBe(true)
    expect(fireEvent.keyDown(region, { key: 'ArrowLeft', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(region, { key: 'ArrowRight', metaKey: true })).toBe(true)
    expect(region.scrollLeft).toBe(80)
  })

  it('ignores arrow keys when focus is inside an interactive child control', () => {
    render(
      <ScrollableTableRegion aria-label="Interactive table">
        <table>
          <tbody>
            <tr>
              <td>
                <button type="button">Edit</button>
                <input aria-label="Amount" defaultValue="100" />
              </td>
            </tr>
          </tbody>
        </table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Interactive table' })
    region.scrollLeft = 60

    const button = screen.getByRole('button', { name: 'Edit' })
    expect(fireEvent.keyDown(button, { key: 'ArrowRight' })).toBe(true)
    expect(region.scrollLeft).toBe(60)

    const input = screen.getByLabelText('Amount')
    expect(fireEvent.keyDown(input, { key: 'ArrowLeft' })).toBe(true)
    expect(region.scrollLeft).toBe(60)
  })

  it('respects a custom onKeyDown handler that prevents default', () => {
    const onKeyDown = vi.fn((e) => e.preventDefault())
    render(
      <ScrollableTableRegion aria-label="Custom keydown table" onKeyDown={onKeyDown}>
        <table><tbody><tr><td>Cell</td></tr></tbody></table>
      </ScrollableTableRegion>
    )
    const region = screen.getByRole('region', { name: 'Custom keydown table' })
    region.scrollLeft = 20
    fireEvent.keyDown(region, { key: 'ArrowRight' })
    expect(onKeyDown).toHaveBeenCalledOnce()
    expect(region.scrollLeft).toBe(20)
  })
})

describe('UpDown tables adopt ScrollableTableRegion', () => {
  it('wraps ScorecardAnalysis heatmap and Failure Patterns tables in named focusable regions', async () => {
    const to = new Date()
    const from = new Date(to.getTime() - 7 * 86400000)
    const params = new URLSearchParams({
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
    })
    mockApi({
      [`GET /api/updown/scorecard-analysis?${params}`]: {
        summary: {
          perpRealizedPnl: 120,
          perpRounds: 4,
          perpWinRate: 75,
          perpDirectionalAccuracy: 62,
          perpDirectionalOutcomes: 40,
          predictions: 50,
          bestIndicator: 'rsi',
          bestIndicatorSamples: 25,
        },
        perpAnalysis: { wins: 3, losses: 1 },
        heatmap: {
          rsi: { '15m': { accuracy: 65, correct: 13, total: 20 } },
        },
        failurePatterns: [
          { indicators: ['rsi', 'macd'], failureRate: 60, failures: 6, total: 10 },
        ],
      },
    })

    render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)

    const heatmapRegion = await screen.findByRole('region', { name: 'Indicator × Timeframe Accuracy' })
    const failureRegion = screen.getByRole('region', { name: 'Failure Patterns' })

    for (const region of [heatmapRegion, failureRegion]) {
      expect(region.tabIndex).toBe(0)
      expect(region.className).toContain('overflow-x-auto')
      expect(region.querySelector('table')).toBeTruthy()
      region.scrollLeft = 50
      expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
      expect(region.scrollLeft).toBe(90)
      expect(fireEvent.keyDown(region, { key: 'ArrowLeft' })).toBe(false)
      expect(region.scrollLeft).toBe(50)
    }
  })

  it('wraps TradeHistory table in a named focusable region with max-h-96 and leaves row buttons untouched', async () => {
    mockApi({
      'GET /api/updown/trades': {
        success: true,
        items: [{ id: 1, date: '2026-09-09', cost: 500, returnAmount: 650, pnl: 150, direction: 'up' }],
        total: 1,
        summary: { count: 1, wins: 1, losses: 0, totalCost: 500, totalReturn: 650, totalPnl: 150 },
      },
    })

    renderWithToasts(<TradeHistory />)

    const region = await screen.findByRole('region', { name: 'Trade History' })
    expect(region.tabIndex).toBe(0)
    expect(region.className).toContain('overflow-x-auto')
    expect(region.className).toContain('max-h-96')
    expect(region.querySelector('table')).toBeTruthy()

    region.scrollLeft = 40
    expect(fireEvent.keyDown(region, { key: 'ArrowRight' })).toBe(false)
    expect(region.scrollLeft).toBe(80)

    const editButton = screen.getByRole('button', { name: /Edit trade from/ })
    expect(fireEvent.keyDown(editButton, { key: 'ArrowLeft' })).toBe(true)
    expect(region.scrollLeft).toBe(80)
  })
})
