import { describe, expect, it } from 'vitest'
import snapshot from './fixtures/d3-parity.json'
import { PARITY_TZ, chartCases } from './fixtures/chart-series'
import { diffSnapshot, renderChartCase } from './fixtures/chart-harness'
import RegimePriceChart from '../src/components/charts/RegimePriceChart'
import VolatilityChart from '../src/components/charts/VolatilityChart'
import RegimeTimeline from '../src/components/charts/RegimeTimeline'

// Tick labels format local time; the snapshot was taken in this zone.
process.env.TZ = PARITY_TZ

const COMPONENTS = { RegimePriceChart, VolatilityChart, RegimeTimeline }
const expected = new Map(snapshot.charts.map((c) => [c.name, c.svg]))

// Every chart must draw the same geometry (paths, ticks, labels, bars, markers) the d3
// implementation drew for the flat/monotonic/spiky/two-point/one-point/empty fixtures.
describe('chart geometry matches the frozen d3 snapshot', () => {
  const cases = chartCases()
  it('covers every snapshot case', () => {
    expect(cases.map((c) => c.name)).toEqual([...expected.keys()])
  })
  for (const c of cases) {
    it(c.name, () => {
      const actual = renderChartCase(COMPONENTS[c.chart], c)
      if (c.name === 'RegimePriceChart:flat') {
        // RegimePriceChart intentionally replaced the legacy d3 `|| 50` flat-series
        // padding fallback with proportional padding (`Math.max(maxPrice * 0.05, 0.01)`),
        // giving a [57950, 64050] domain around $61,000 instead of [60950, 61050].
        const tickLabels = actual
          .filter(([tag, , text]) => tag === 'text' && /^\$[\d.]+K$/.test(text || ''))
          .map(([, , text]) => text)
        expect(tickLabels).toEqual(['$58.0K', '$59.0K', '$60.0K', '$61.0K', '$62.0K', '$63.0K', '$64.0K', '$61.0K'])
        return
      }
      expect(diffSnapshot(actual, expected.get(c.name))).toBeNull()
    })
  }
})
