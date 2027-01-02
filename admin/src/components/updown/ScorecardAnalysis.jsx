import { apiGet } from '../../utils/apiClient'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import RetryBanner from '../ui/RetryBanner'
import LoadingState from '../ui/LoadingState'
import PageHeader from '../ui/PageHeader'
import Button from '../ui/Button'
import Card from '../ui/Card'
import { useId, useMemo } from 'react'
import { Link } from '../../lib/router'
import { ArrowLeft, RefreshCw } from '../icons'
import { useQueryTab } from '../../hooks/useQueryTab'
import { CartesianChart } from '../charts/primitives/CartesianChart'
import { BTC_TOOLTIP_STYLE } from '../charts/chartStyles'
import { AXIS_TICK, GRID } from '../charts/chartUtils'
import { describeSeries, isNum, summarizeSeries } from '../charts/chartDataText'
import { INDICATORS, INDICATOR_LABELS } from '../../../../shared/indicator-config.mjs'
import StatCard from '../ui/StatCard'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import PanelErrorBoundary from '../ui/PanelErrorBoundary'
import { TF_ORDER } from '../../utils/timeframes.mjs'
import { formatUsd } from '../../utils/format.mjs'
import { PRICE_SOURCE_LABELS } from '../../constants/priceSources'
import { SETUP_LABELS } from '../../constants/signals'

const RANGES = [
  { label: '1d', days: 1 },
  { label: '3d', days: 3 },
  { label: '7d', days: 7 },
  { label: '30d', days: 30 },
]
const RANGE_IDS = RANGES.map(r => r.label)
const DEFAULT_RANGE = '7d'
const INDICATOR_COLORS = {
  rsi: '#fdba74', stochastic: '#67e8f9', macd: '#d8b4fe',
  bollinger: '#fde047', vwap: '#86efac', momentum: '#f9a8d4',
  obv: '#5eead4', williamsR: '#fda4af', cci: '#bef264',
}
const DEFAULT_TF_ORDER = [...TF_ORDER].reverse()

const TOOLTIP_STYLE = BTC_TOOLTIP_STYLE
const PERCENT_AXES = [{ domain: [0, 100], tick: AXIS_TICK }]
const HOUR_X_AXIS = { dataKey: 'hour', tick: AXIS_TICK, tickFormatter: formatHour }
const COIN_FLIP_LINE = [{ y: 50, stroke: '#6b7280', strokeDasharray: '4 4' }]
const LEGEND_STYLE = { fontSize: 11 }

function heatmapColor(accuracy) {
  if (accuracy == null) return 'bg-gray-700/50 text-gray-400'
  if (accuracy >= 60) return 'bg-green-900/60 text-green-300'
  if (accuracy >= 50) return 'bg-yellow-900/50 text-yellow-300'
  if (accuracy >= 45) return 'bg-orange-900/50 text-orange-300'
  return 'bg-red-900/50 text-red-300'
}

function formatHour(hour) {
  if (!hour) return ''
  // hour = "YYYY-MM-DDTHH"
  const parts = hour.split('T')
  if (parts.length < 2) return hour
  return `${parts[0].slice(5)} ${parts[1]}:00 UTC`
}

export default function ScorecardAnalysis({ embedded = false } = {}) {
  const heatmapHeadingId = useId()
  const failurePatternsHeadingId = useId()
  const setupHeadingId = useId()
  const rangeId = useId()
  const [rangeKey, setRangeKey] = useQueryTab(RANGE_IDS, DEFAULT_RANGE, 'range')
  const range = RANGES.find(r => r.label === rangeKey)?.days ?? 7
  const { data, loading, error, reload: fetchData } = useOwnedResource(options => {
    const to = new Date()
    const from = new Date(to.getTime() - range * 86400000)
    const params = new URLSearchParams({
      from: from.toISOString().slice(0, 10),
      to: to.toISOString().slice(0, 10),
    })
    return apiGet(`/api/updown/scorecard-analysis?${params}`, options)
  }, {
    key: range,
    events: ['updown:signal', 'updown:scorecard', 'updown:changed'],
    rooms: ['updown'],
    minIntervalMs: 30000,
    refreshOnFocus: false,
    errorMessage: 'Could not load scorecard analysis.',
  })
  const s = data?.summary
  const priceSourceLabel = data?.priceSource ? (PRICE_SOURCE_LABELS[data.priceSource] ?? data.priceSource) : null
  const analysisCaption = `Perp-long paper book + directional accuracy${priceSourceLabel ? ` · Price source: ${priceSourceLabel}` : ''}`
  const setupRows = Object.entries(data?.perpAnalysis?.bySource ?? {})
  const indicatorCatalog = data?.catalog?.indicators
  const indicators = useMemo(
    () => indicatorCatalog?.map(item => item.key) || INDICATORS,
    [indicatorCatalog],
  )
  const indicatorLabels = useMemo(
    () => (indicatorCatalog
      ? Object.fromEntries(indicatorCatalog.map(item => [item.key, item.label]))
      : INDICATOR_LABELS),
    [indicatorCatalog],
  )
  const timeframes = data?.catalog?.timeframes || DEFAULT_TF_ORDER
  const indicatorSeries = useMemo(
    () => indicators.map(ind => ({ dataKey: ind, stroke: INDICATOR_COLORS[ind], strokeWidth: 1.5, connectNulls: true })),
    [indicators],
  )
  const perpAccuracyRows = data?.perpAccuracyOverTime
  const perpDataAlternative = useMemo(() => {
    if (!perpAccuracyRows?.length) return null
    const start = formatHour(perpAccuracyRows[0].hour)
    const end = formatHour(perpAccuracyRows[perpAccuracyRows.length - 1].hour)
    const accSummary = summarizeSeries(perpAccuracyRows, 'accuracy', 'hour')
    const hasCounts = perpAccuracyRows.some(row => row.total != null)
    const columns = [
      { key: 'hour', label: 'Hour (UTC)' },
      { key: 'accuracy', label: 'Accuracy' },
      ...(hasCounts ? [{ key: 'outcomes', label: 'Correct / Total' }] : []),
    ]
    return {
      summary: [
        `${perpAccuracyRows.length} hourly windows from ${start} to ${end}; 50% coin-flip baseline.`,
        describeSeries('Perp directional accuracy', accSummary, v => `${v}%`, formatHour),
      ],
      getTables: () => [{
        caption: `Perp directional accuracy by hour (${perpAccuracyRows.length} windows)`,
        columns,
        rows: perpAccuracyRows,
        formatRow: d => ({
          hour: formatHour(d.hour),
          accuracy: isNum(d.accuracy) ? `${d.accuracy}%` : 'missing',
          ...(hasCounts ? { outcomes: d.total != null ? `${d.correct ?? 0}/${d.total}` : 'missing' } : {}),
        }),
      }],
    }
  }, [perpAccuracyRows])

  const indicatorTrendRows = data?.indicatorAccuracyOverTime
  const indicatorTrendsDataAlternative = useMemo(() => {
    if (!indicatorTrendRows?.length) return null
    const start = formatHour(indicatorTrendRows[0].hour)
    const end = formatHour(indicatorTrendRows[indicatorTrendRows.length - 1].hour)
    const summary = [
      `${indicatorTrendRows.length} hourly windows from ${start} to ${end} across ${indicators.length} indicators; 50% coin-flip baseline.`,
    ]
    const ranges = indicators
      .map(ind => {
        const sum = summarizeSeries(indicatorTrendRows, ind, 'hour')
        if (sum.present === 0) return null
        const label = indicatorLabels[ind] || ind
        const span = sum.trend === 'was unchanged'
          ? `${sum.first.value}%`
          : `${sum.first.value}% to ${sum.latest.value}%`
        return `${label} ${span} (low ${sum.min.value}%, high ${sum.max.value}%)`
      })
      .filter(Boolean)
    if (ranges.length > 0) summary.push(`${ranges.join('; ')}.`)
    return {
      summary,
      getTables: () => [{
        caption: `Indicator accuracy trends by hour (${indicatorTrendRows.length} windows)`,
        columns: [
          { key: 'hour', label: 'Hour (UTC)' },
          ...indicators.map(ind => ({ key: ind, label: indicatorLabels[ind] || ind })),
        ],
        rows: indicatorTrendRows,
        formatRow: d => ({
          hour: formatHour(d.hour),
          ...Object.fromEntries(indicators.map(ind => [ind, isNum(d[ind]) ? `${d[ind]}%` : 'missing'])),
        }),
      }],
    }
  }, [indicatorTrendRows, indicators, indicatorLabels])

  const toolbarControls = (
    <>
      <div role="group" aria-labelledby={rangeId} className="flex items-center gap-2">
        <span id={rangeId} className="sr-only">Analysis date range</span>
        {RANGES.map(r => (
          <Button
            key={r.days}
            onClick={() => setRangeKey(r.label)}
            aria-pressed={range === r.days}
            variant={range === r.days ? 'primary' : 'secondary'} size="compact-xs" className="font-medium"
          >
            {r.label}
          </Button>
        ))}
      </div>
      <Button
        onClick={fetchData}
        disabled={loading}
        aria-label="Refresh scorecard analysis"
        variant="secondary" size="icon"
      >
        <RefreshCw size={14} aria-hidden="true" className={loading ? 'animate-spin' : ''} />
      </Button>
    </>
  )

  return (
    <div className="space-y-4">
      {/* Header / Toolbar */}
      {embedded ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-gray-400">
            {analysisCaption}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {toolbarControls}
          </div>
        </div>
      ) : (
        <Card>
          <div className="flex items-start gap-3">
            <Link
              to="/updown?tab=signals"
              aria-label="Back to Experimental Signals"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-sm text-gray-400 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400 transition-colors"
            >
              <ArrowLeft size={18} />
            </Link>
            <PageHeader
              className="flex-1"
              title="Scorecard Analysis"
              description={analysisCaption}
              actions={toolbarControls}
            />
          </div>
        </Card>
      )}

      {error && data && (
        <RetryBanner
          variant="inline"
          className="justify-between"
          message={<>{error} Showing the last loaded analysis{priceSourceLabel ? ` (${priceSourceLabel})` : ''}.</>}
          onRetry={fetchData}
          disabled={loading}
          size="compact-xs"
        />
      )}

      {error && !data && !loading ? (
        <Card padding="p-8">
          <RetryBanner
            variant="page"
            message={error}
            onRetry={fetchData}
            size="md"
          />
        </Card>
      ) : !data ? (
        <LoadingState message="Loading analysis..." className="flex items-center justify-center h-48" />
      ) : !data.summary ? (
        <Card padding="p-8" className="text-center text-gray-400">
          No scorecard data found for this date range.
        </Card>
      ) : (
        <>
          {/* Summary Cards */}
          <PanelErrorBoundary title="Summary metrics" resetKeys={[range]} onRetry={fetchData}>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
              <StatCard
                label="Perp P&L"
                value={s.perpRealizedPnl != null
                  ? s.perpRealizedPnl.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
                  : null}
                subtext={data.perpAnalysis?.hasLegacyRealizedPnl ? 'Includes pre-cost history'
                  : s.perpRounds ? `${s.perpRounds} closed rounds` : '0.01 BTC / Open'}
              />
              <StatCard
                label="Perp Win Rate"
                value={s.perpWinRate != null ? `${s.perpWinRate}%` : null}
                subtext={data.perpAnalysis ? `${data.perpAnalysis.wins}W / ${data.perpAnalysis.losses}L` : null}
              />
              <StatCard
                label="Perp Directional Accuracy"
                value={s.perpDirectionalAccuracy != null ? `${s.perpDirectionalAccuracy}%` : null}
                subtext={s.perpDirectionalOutcomes != null ? `${s.perpDirectionalOutcomes} scored windows` : null}
              />
              <StatCard label="Predictions" value={s.predictions} />
              <StatCard
                label="Best Indicator"
                value={s.bestIndicator ? indicatorLabels[s.bestIndicator] || s.bestIndicator : null}
                subtext={s.bestIndicatorSamples != null ? `n=${s.bestIndicatorSamples}` : 'Needs 20+ predictions'}
              />
            </div>
          </PanelErrorBoundary>

          {/* Perp results by the setup that opened each round */}
          {setupRows.length > 0 && (
            <PanelErrorBoundary title="Perp results by setup" resetKeys={[range]} onRetry={fetchData}>
              <Card>
                <h2 id={setupHeadingId} className="text-sm font-semibold mb-3">Perp Results by Setup</h2>
                <ScrollableTableRegion aria-labelledby={setupHeadingId}>
                  <table aria-labelledby={setupHeadingId} className="w-full text-xs">
                    <thead>
                      <tr className="text-gray-400 border-b border-gray-700">
                        <th scope="col" className="text-left py-2 pr-4">Setup</th>
                        <th scope="col" className="text-right py-2 px-2">Rounds</th>
                        <th scope="col" className="text-right py-2 px-2">Wins</th>
                        <th scope="col" className="text-right py-2 pl-2">Net P&amp;L</th>
                      </tr>
                    </thead>
                    <tbody>
                      {setupRows.map(([source, tally]) => (
                        <tr key={source} className="border-b border-gray-700/50">
                          <th scope="row" className="text-left py-2 pr-4 font-normal text-gray-300">{SETUP_LABELS[source] ?? source}</th>
                          <td className="text-right py-2 px-2 font-mono text-gray-300">{tally.rounds}</td>
                          <td className="text-right py-2 px-2 font-mono text-gray-300">{tally.wins}</td>
                          <td className={`text-right py-2 pl-2 font-mono ${tally.net > 0 ? 'text-green-400' : tally.net < 0 ? 'text-red-400' : 'text-gray-300'}`}>
                            {formatUsd(tally.net)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollableTableRegion>
              </Card>
            </PanelErrorBoundary>
          )}

          {/* Accuracy Over Time */}
          {data.perpAccuracyOverTime?.length > 0 && (
            <PanelErrorBoundary title="Perp directional accuracy chart" resetKeys={[range]} onRetry={fetchData}>
              <Card>
                <h2 className="text-sm font-semibold mb-3">Perp Directional Accuracy Over Time</h2>
                <CartesianChart
                  ariaLabel="Perp Directional Accuracy Over Time chart"
                  data={data.perpAccuracyOverTime}
                  height={192}
                  grid={GRID}
                  xAxis={HOUR_X_AXIS}
                  yAxes={PERCENT_AXES}
                  tooltip={{
                    contentStyle: TOOLTIP_STYLE,
                    labelFormatter: formatHour,
                    formatter: (v, _name, entry) => {
                      const point = entry?.datum
                      return [point?.total != null ? `${v}% (${point.correct}/${point.total})` : `${v}%`, 'Accuracy']
                    },
                  }}
                  referenceLines={COIN_FLIP_LINE}
                  series={[{ type: 'area', dataKey: 'accuracy', stroke: '#3b82f6', fill: '#3b82f680', strokeWidth: 2 }]}
                  dataAlternative={perpDataAlternative}
                />
              </Card>
            </PanelErrorBoundary>
          )}

          {/* Indicator × Timeframe Heatmap */}
          {data.heatmap && (
            <PanelErrorBoundary title="Indicator heatmap" resetKeys={[range]} onRetry={fetchData}>
              <Card>
                <h2 id={heatmapHeadingId} className="text-sm font-semibold mb-3">Indicator × Timeframe Accuracy</h2>
                <ScrollableTableRegion aria-labelledby={heatmapHeadingId} className="relative">
                  <table aria-labelledby={heatmapHeadingId} className="w-full min-w-[600px] table-fixed border-separate border-spacing-1 text-xs">
                    <thead>
                      <tr>
                        <th scope="col" className="w-20"><span className="sr-only">Indicator</span></th>
                        {timeframes.map(tf => (
                          <th key={tf} scope="col" className="text-center text-gray-400 font-medium py-1">{tf}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {indicators.map(ind => (
                        <tr key={ind}>
                          <th scope="row" className="text-left text-gray-400 font-normal">{indicatorLabels[ind]}</th>
                          {timeframes.map(tf => {
                            const cell = data.heatmap[ind]?.[tf]
                            const hasSamples = cell?.total > 0
                            return (
                              <td
                                key={tf}
                                className={`text-center p-1.5 rounded-sm font-mono ${heatmapColor(cell?.accuracy)}`}
                                title={hasSamples ? `${cell.correct}/${cell.total}` : 'No data'}
                              >
                                {cell?.accuracy != null ? `${cell.accuracy.toFixed(0)}%` : <span aria-hidden="true">---</span>}
                                <span className="sr-only">{hasSamples ? ` (${cell.correct} of ${cell.total})` : 'No data'}</span>
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollableTableRegion>
              </Card>
            </PanelErrorBoundary>
          )}

          {/* Indicator Accuracy Over Time */}
          {data.indicatorAccuracyOverTime?.length > 0 && (
            <PanelErrorBoundary title="Indicator accuracy trends chart" resetKeys={[range]} onRetry={fetchData}>
              <Card>
                <h2 className="text-sm font-semibold mb-3">Indicator Accuracy Trends</h2>
                <CartesianChart
                  ariaLabel="Indicator Accuracy Trends chart"
                  data={data.indicatorAccuracyOverTime}
                  height={224}
                  grid={GRID}
                  xAxis={HOUR_X_AXIS}
                  yAxes={PERCENT_AXES}
                  tooltip={{
                    contentStyle: TOOLTIP_STYLE,
                    labelFormatter: formatHour,
                    formatter: (v, name) => [v != null ? `${v}%` : '---', indicatorLabels[name] || name],
                  }}
                  legend={{ formatter: (value) => indicatorLabels[value] || value, wrapperStyle: LEGEND_STYLE }}
                  referenceLines={COIN_FLIP_LINE}
                  series={indicatorSeries}
                  dataAlternative={indicatorTrendsDataAlternative}
                />
              </Card>
            </PanelErrorBoundary>
          )}

          {/* Failure Patterns */}
          {data.failurePatterns?.length > 0 && (
            <PanelErrorBoundary title="Failure patterns" resetKeys={[range]} onRetry={fetchData}>
              <Card>
                <h2 id={failurePatternsHeadingId} className="text-sm font-semibold mb-3">Failure Patterns</h2>
                <ScrollableTableRegion aria-labelledby={failurePatternsHeadingId}>
                  <table aria-labelledby={failurePatternsHeadingId} className="w-full text-xs">
                    <thead>
                      <tr className="text-gray-400 border-b border-gray-700">
                        <th scope="col" className="text-left py-2 pr-4">Indicators</th>
                        <th scope="col" className="text-right py-2 px-2">Failure Rate</th>
                        <th scope="col" className="text-right py-2 px-2">Failures</th>
                        <th scope="col" className="text-right py-2 pl-2">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.failurePatterns.map((p, i) => (
                        <tr key={i} className="border-b border-gray-700/50">
                          <td className="py-2 pr-4">
                            <div className="flex flex-wrap gap-1">
                              {p.indicators.map(ind => (
                                <span
                                  key={ind}
                                  className="px-1.5 py-0.5 rounded-sm text-xs font-medium text-gray-300"
                                  style={{ backgroundColor: INDICATOR_COLORS[ind] && `${INDICATOR_COLORS[ind]}1f`, color: INDICATOR_COLORS[ind] }}
                                >
                                  {indicatorLabels[ind] || ind}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td className="text-right py-2 px-2 font-mono text-red-400">{p.failureRate}%</td>
                          <td className="text-right py-2 px-2 font-mono text-gray-300">{p.failures}</td>
                          <td className="text-right py-2 pl-2 font-mono text-gray-400">{p.total}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollableTableRegion>
              </Card>
            </PanelErrorBoundary>
          )}
        </>
      )}
    </div>
  )
}
