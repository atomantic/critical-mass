import { AXIS_STROKE, formatHourMinute, solidAxis } from './chartUtils'
import { CHART_CONTRAST, regimeZoneFill } from './chartStyles'
import ChartDataAlternative from './ChartDataAlternative'
import { Axis } from './primitives/Axis'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { AlertTriangle, RefreshCw } from '../icons'

/**
 * Shared card, empty-state, accessible SVG frame, regime zone backdrop,
 * bottom/left axes, and ChartDataAlternative shell for XY regime charts.
 */
export default function RegimeChartFrame({
  containerRef,
  containerWidth,
  height,
  className = '',
  hasData,
  emptyMessage,
  error = null,
  onRetry,
  headingId,
  summaryId,
  heading,
  headingClassName = '',
  plot,
  defs,
  zoneAlpha,
  axisUnitLabel,
  yScale,
  leftAxisTicks,
  formatTick,
  textAlternative,
  afterAxes,
  children,
}) {
  const headingClass = headingClassName
    ? `text-sm font-medium text-gray-400 mb-2 ${headingClassName}`
    : 'text-sm font-medium text-gray-400 mb-2'

  if (!hasData) {
    const genericChartError = error && /^chart history unavailable\.?$/i.test(String(error).trim())
    return (
      <div ref={containerRef} className={`bg-gray-800 rounded-lg p-4 ${className}`}>
        <h2 id={headingId} className={headingClass}>
          {heading}
        </h2>
        {error ? (
          <div
            role="alert"
            data-chart-error
            className="flex flex-col items-center justify-center rounded-lg border border-gray-700/80 bg-gray-900/60 p-4 text-center"
            style={{ height }}
          >
            <div className="mb-2.5 flex h-9 w-9 items-center justify-center rounded-full border border-amber-500/30 bg-amber-500/15 text-amber-300">
              <AlertTriangle size={18} />
            </div>
            <p className="text-sm font-medium text-gray-100">Chart history unavailable</p>
            <p className="mt-1 max-w-md text-xs text-gray-400">
              {genericChartError ? 'Live updates remain active.' : error}
            </p>
            {onRetry && (
              <Button
                type="button"
                onClick={onRetry}
                variant="secondary"
                size="compact-xs"
                className="mt-3 gap-1.5 border border-gray-600"
              >
                <RefreshCw size={14} />
                <span>Retry</span>
              </Button>
            )}
          </div>
        ) : (
          <div
            data-chart-empty
            className="flex items-center justify-center"
            style={{ height }}
          >
            <span className="text-sm text-gray-400">{emptyMessage}</span>
          </div>
        )}
        <div aria-hidden="true" className="mt-1.5 text-xs leading-4 invisible select-none">
          &nbsp;
        </div>
      </div>
    )
  }

  return (
    <div ref={containerRef} className={`bg-gray-800 rounded-lg p-4 ${className}`}>
      <h2 id={headingId} className={headingClass}>
        {heading}
      </h2>
      {error && (
        <StatusAlert
          tone="warning"
          size="compact"
          data-chart-warning
          className="mb-2"
          action={onRetry ? (
            <Button
              type="button"
              onClick={onRetry}
              variant="secondary"
              size="micro"
              className="shrink-0 gap-1"
            >
              <RefreshCw size={12} />
              <span>Retry</span>
            </Button>
          ) : null}
        >
          {error}
        </StatusAlert>
      )}
      <svg
        role="img"
        aria-labelledby={headingId}
        aria-describedby={summaryId}
        className="w-full"
        width={plot ? containerWidth : undefined}
        height={plot ? height : undefined}
        style={{ height }}
      >
        {plot && (
          <g transform={`translate(${plot.margin.left},${plot.margin.top})`}>
            {defs}
            {plot.zones.map(({ mode, x, width }, i) => (
              <rect
                key={i}
                x={x}
                y={0}
                width={width}
                height={plot.innerHeight}
                fill={regimeZoneFill(mode, zoneAlpha)}
              />
            ))}
            {/* Ticks are bare for non-USD quotes, so the axis names the currency. */}
            {axisUnitLabel && (
              <text x={-plot.margin.left} y={-8} fill={CHART_CONTRAST.axisText} fontSize="10px">
                {axisUnitLabel}
              </text>
            )}
            {children}
            <Axis
              orient="bottom"
              transform={`translate(0,${plot.innerHeight})`}
              scale={plot.xScale}
              ticks={plot.xScale.ticks(6)}
              format={formatHourMinute}
              {...solidAxis(AXIS_STROKE)}
            />
            <Axis
              orient="left"
              scale={yScale}
              ticks={yScale.ticks(leftAxisTicks)}
              format={formatTick}
              {...solidAxis(AXIS_STROKE)}
            />
            {afterAxes}
          </g>
        )}
      </svg>
      <ChartDataAlternative
        summaryId={summaryId}
        summary={textAlternative.summary}
        getTables={textAlternative.getTables}
      />
    </div>
  )
}
