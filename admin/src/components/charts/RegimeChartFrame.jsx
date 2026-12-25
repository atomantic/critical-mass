import { AXIS_STROKE, formatHourMinute, solidAxis } from './chartUtils'
import { CHART_CONTRAST, regimeZoneFill } from './chartStyles'
import ChartDataAlternative from './ChartDataAlternative'
import { Axis } from './primitives/Axis'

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
  if (!hasData) {
    return (
      <div
        ref={containerRef}
        className={`flex items-center justify-center bg-gray-800 rounded-lg ${className}`}
        style={{ height }}
      >
        <span className="text-sm text-gray-400">{emptyMessage}</span>
      </div>
    )
  }

  return (
    <div ref={containerRef} className={`bg-gray-800 rounded-lg p-4 ${className}`}>
      <h2
        id={headingId}
        className={headingClassName ? `text-sm font-medium text-gray-400 mb-2 ${headingClassName}` : 'text-sm font-medium text-gray-400 mb-2'}
      >
        {heading}
      </h2>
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
