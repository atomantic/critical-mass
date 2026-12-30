import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { areaPath, extent, linePath, linearScale, pointScale } from '../../../lib/chart-math'
import ChartDataAlternative from '../ChartDataAlternative'
import { AXIS_STROKE } from '../chartUtils'
import { Axis } from './Axis'
import { ChartContext } from './chartContext'
import { ClipRect, Grid } from './Grid'
import { Legend } from './Legend'
import { ReferenceLine } from './ReferenceLine'
import { Responsive } from './Responsive'
import { pointInRect, svgId, useElementSize } from './chartMeasurement'
import { TooltipContent } from './Tooltip'
import { tooltipText } from './tooltipModel'

const DEFAULT_MARGIN = { top: 5, right: 5, bottom: 5, left: 5 }
const X_AXIS_HEIGHT = 30
const Y_AXIS_WIDTH = 60
// Legend height assumed until the wrapped legend has been measured.
const LEGEND_HEIGHT = 24
const DEFAULT_COLOR = '#3182bd'
const TICK_COUNT = 5
const TICK_GAP = 5
const FONT_SIZE = 12

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const seriesColor = (s) => s.stroke ?? s.fill ?? DEFAULT_COLOR

// Indices of ticks whose labels (extent `sizes[i]` along the axis) do not collide.
// preserveEnd keeps the last tick and walks back; preserveStartEnd keeps both ends.
function selectTicks(positions, sizes, interval) {
  const n = positions.length
  if (n === 0) return []
  const clear = (a, b) => Math.abs(positions[b] - positions[a]) >= (sizes[a] + sizes[b]) / 2 + TICK_GAP
  if (interval === 'preserveStartEnd') {
    const kept = [0]
    for (let i = 1; i < n - 1; i++) {
      if (clear(kept[kept.length - 1], i) && clear(i, n - 1)) kept.push(i)
    }
    if (n > 1) kept.push(n - 1)
    return kept
  }
  const kept = [n - 1]
  for (let i = n - 2; i >= 0; i--) {
    if (clear(i, kept[kept.length - 1])) kept.push(i)
  }
  return kept.reverse()
}

// Lazy variant of selectTicks for monotonic non-decreasing x-axis positions: formats and
// measures only candidate indices that can clear the previous kept tick.
function selectLazyTicks(n, rawX, measure, interval) {
  if (n === 0) return []
  const clear = (a, b) => {
    const ma = measure(a)
    const mb = measure(b)
    return Math.abs(mb.center - ma.center) >= (ma.width + mb.width) / 2 + TICK_GAP
  }
  const firstAtOrAfter = (start, end, target) => {
    let lo = start
    let hi = end
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (rawX(mid) < target) lo = mid + 1
      else hi = mid - 1
    }
    return lo
  }
  const lastAtOrBefore = (start, end, target) => {
    let lo = start
    let hi = end
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (rawX(mid) <= target) lo = mid + 1
      else hi = mid - 1
    }
    return hi
  }

  if (interval === 'preserveStartEnd') {
    const kept = [0]
    measure(0)
    if (n === 1) return kept
    const endTick = measure(n - 1)
    const maxRawX = endTick.center - endTick.width / 2 - TICK_GAP
    const hi = lastAtOrBefore(1, n - 2, maxRawX)

    while (true) {
      const last = kept[kept.length - 1]
      const lastTick = measure(last)
      const minRawX = lastTick.center + lastTick.width / 2 + TICK_GAP
      const lo = firstAtOrAfter(last + 1, hi, minRawX)
      if (lo > hi) break

      let guess = Math.min(hi, firstAtOrAfter(lo, hi, lastTick.center + lastTick.width + TICK_GAP))
      let candidate = -1
      if (clear(last, guess)) {
        candidate = guess
        for (let j = guess - 1; j >= lo; j--) {
          if (clear(last, j)) candidate = j
          else break
        }
      } else {
        while (guess < hi) {
          const g = measure(guess)
          const nextTarget = lastTick.center + (lastTick.width + g.width) / 2 + TICK_GAP
          const next = Math.max(guess + 1, firstAtOrAfter(guess + 1, hi, nextTarget))
          if (next > hi) break
          guess = next
          if (clear(last, guess)) {
            candidate = guess
            for (let j = guess - 1; j >= lo; j--) {
              if (clear(last, j)) candidate = j
              else break
            }
            break
          }
        }
      }

      if (candidate === -1 || !clear(candidate, n - 1)) break
      kept.push(candidate)
    }

    kept.push(n - 1)
    return kept
  }

  const kept = [n - 1]
  measure(n - 1)
  while (true) {
    const last = kept[kept.length - 1]
    const lastTick = measure(last)
    const maxRawX = lastTick.center - lastTick.width / 2 - TICK_GAP
    const hi = lastAtOrBefore(0, last - 1, maxRawX)
    if (hi < 0) break

    let guess = Math.max(0, lastAtOrBefore(0, hi, lastTick.center - lastTick.width - TICK_GAP))
    let candidate = -1
    if (clear(guess, last)) {
      candidate = guess
      for (let j = guess + 1; j <= hi; j++) {
        if (clear(j, last)) candidate = j
        else break
      }
    } else {
      while (guess > 0) {
        const g = measure(guess)
        const nextTarget = lastTick.center - (lastTick.width + g.width) / 2 - TICK_GAP
        const next = Math.min(guess - 1, lastAtOrBefore(0, guess - 1, nextTarget))
        if (next < 0) break
        guess = next
        if (clear(guess, last)) {
          candidate = guess
          for (let j = guess + 1; j <= hi; j++) {
            if (clear(j, last)) candidate = j
            else break
          }
          break
        }
      }
    }

    if (candidate === -1) break
    kept.push(candidate)
  }
  return kept.reverse()
}

// Recharts' default orderings: legend entries by value, tooltip rows by series name.
const sortBy = (items, key) => [...items].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0))

// Rough rendered width of a tick label (no layout engine to measure with).
const labelWidth = (label, fontSize) => String(label).length * fontSize * 0.6

// Numeric y scale: an explicit [min, max] is kept (and only widened to fit the data unless
// allowDataOverflow). An 'auto' bound is the data extreme; an omitted bound is the data
// extreme with zero included. Any data-driven bound is niced.
function yScaleFor({ domain = [], allowDataOverflow }, values, range) {
  const [dataMin = 0, dataMax = 0] = extent(values)
  const fixedMin = finite(domain[0])
  const fixedMax = finite(domain[1])
  let lo = fixedMin ?? (domain[0] === 'auto' ? dataMin : Math.min(0, dataMin))
  let hi = fixedMax ?? (domain[1] === 'auto' ? dataMax : Math.max(0, dataMax))
  if (!allowDataOverflow && values.length) {
    lo = Math.min(lo, dataMin)
    hi = Math.max(hi, dataMax)
  }
  if (lo === hi) hi = lo + 1
  const scale = linearScale([lo, hi], range)
  return fixedMin != null && fixedMax != null ? scale : scale.nice(TICK_COUNT)
}

// Stacked series (same stackId) sit on the running total; empty samples stack as zero.
function resolveSeries(series, data) {
  const totals = {}
  return series.map((s) => {
    const values = data.map((d) => finite(d[s.dataKey]))
    if (!s.stackId) return { ...s, values, upper: values, lower: null }
    const base = (totals[s.stackId] ??= data.map(() => 0))
    const lower = base.slice()
    const upper = values.map((v, i) => (base[i] += v ?? 0))
    return { ...s, values, upper, lower }
  })
}

function tooltipTransform(x, y, width, svgHeight) {
  const tx = x > width / 2 ? `calc(${x - 10}px - 100%)` : `${x + 10}px`
  const ty = y > svgHeight / 2 ? `calc(${y - 10}px - 100%)` : `${y + 10}px`
  return `translate(${tx}, ${ty})`
}

// Hover and keyboard state live here. The static SVG elements are created by
// Plot and retain their identity through cursor updates.
function InteractiveSvg({ width, svgHeight, ariaLabel, decorative, summaryId, tooltip, geometry, sampleCount, data, axesLayer, children }) {
  const [activeIndex, setActiveIndex] = useState(null)
  const { plot, x, layers, categoryOf } = geometry
  // sampleCount can shrink while a keyboard-focused tooltip holds an old index.
  const index = activeIndex == null || sampleCount === 0
    ? undefined
    : Math.min(activeIndex, sampleCount - 1)
  const hasActiveTooltip = Boolean(tooltip && index != null)

  const overlayNodeRef = useRef(null)
  const overlayRectRef = useRef(null)
  const tooltipRef = useRef(null)
  const tooltipYRef = useRef(null)
  const activeIndexRef = useRef(null)
  const rafIdRef = useRef(null)
  const pendingPointRef = useRef(null)
  const latestRef = useRef({ sampleCount, plot, x, width, svgHeight })

  // Screen-reader text is a snapshot taken on an arrow key press, so live data moving under a
  // selected index updates the visible tooltip without announcing. `revision` remounts the
  // text node so a press is announced even when its text matches the previous one.
  const [announcement, setAnnouncement] = useState({ text: '', revision: 0 })
  const announce = (text) => setAnnouncement((prev) => ({ text, revision: prev.revision + 1 }))

  const cancelPendingFrame = useCallback(() => {
    if (rafIdRef.current != null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    pendingPointRef.current = null
  }, [])

  const dismiss = useCallback(() => {
    cancelPendingFrame()
    activeIndexRef.current = null
    tooltipYRef.current = null
    setActiveIndex(null)
    setAnnouncement((prev) => (prev.text ? { ...prev, text: '' } : prev))
  }, [cancelPendingFrame])

  useLayoutEffect(() => {
    latestRef.current = { sampleCount, plot, x, width, svgHeight }
    activeIndexRef.current = index ?? null
  }, [sampleCount, plot, x, width, svgHeight, index])

  // Cancel any queued animation frame on unmount so stale callbacks cannot fire after teardown.
  useEffect(() => cancelPendingFrame, [cancelPendingFrame])

  // Invalidate cached overlay bounds whenever chart dimensions or plot bounds change.
  useEffect(() => {
    overlayRectRef.current = null
  }, [width, svgHeight, plot.x, plot.y, plot.width, plot.height])

  // Invalidate cached overlay bounds on page/ancestor scroll or window resize while hovering.
  useEffect(() => {
    if (!hasActiveTooltip) return undefined
    const invalidateRect = () => {
      overlayRectRef.current = null
    }
    window.addEventListener('scroll', invalidateRect, { capture: true, passive: true })
    window.addEventListener('resize', invalidateRect, { passive: true })
    return () => {
      window.removeEventListener('scroll', invalidateRect, { capture: true })
      window.removeEventListener('resize', invalidateRect)
    }
  }, [hasActiveTooltip])

  // WCAG 2.2 SC 1.4.13 (SCR39): allow Escape to dismiss hover-triggered tooltips
  // without moving the pointer or changing keyboard focus.
  useEffect(() => {
    if (!hasActiveTooltip) return undefined
    const onWindowKeyDown = (event) => {
      if (event.key === 'Escape') dismiss()
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [hasActiveTooltip, dismiss])

  const applyHover = useCallback((clientX, clientY) => {
    const { sampleCount: count, plot: curPlot, x: curX, width: curWidth, svgHeight: curSvgHeight } = latestRef.current
    if (!count) return
    let rect = overlayRectRef.current
    if (!rect) {
      const node = overlayNodeRef.current
      if (!node) return
      rect = node.getBoundingClientRect()
      overlayRectRef.current = rect
    }
    const [px, py] = pointInRect(clientX, clientY, rect)
    const step = curX.step()
    const i = step ? Math.round(px / step) : 0
    const nextIndex = Math.max(0, Math.min(count - 1, i))
    const nextY = curPlot.y + py

    tooltipYRef.current = nextY
    const prevIndex = activeIndexRef.current
    activeIndexRef.current = nextIndex

    const tooltipNode = tooltipRef.current
    if (tooltipNode) {
      tooltipNode.style.transform = tooltipTransform(curX(nextIndex), nextY, curWidth, curSvgHeight)
    }

    if (prevIndex !== nextIndex) {
      setActiveIndex((prev) => (prev === nextIndex ? prev : nextIndex))
    }
  }, [])

  const onMouseEnter = (event) => {
    overlayRectRef.current = event.currentTarget.getBoundingClientRect()
  }

  const onMouseMove = (event) => {
    if (!sampleCount) return
    const { clientX, clientY } = event
    // Apply the initial hover activation immediately so tooltips appear without a frame delay.
    if (activeIndexRef.current == null && rafIdRef.current == null) {
      applyHover(clientX, clientY)
      return
    }
    pendingPointRef.current = { clientX, clientY }
    if (rafIdRef.current == null) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null
        const pending = pendingPointRef.current
        pendingPointRef.current = null
        if (pending) applyHover(pending.clientX, pending.clientY)
      })
    }
  }

  const onMouseLeave = () => {
    cancelPendingFrame()
    overlayRectRef.current = null
    activeIndexRef.current = null
    tooltipYRef.current = null
    setActiveIndex(null)
  }

  const payloadAt = (i) => sortBy(layers
    .filter((s) => s.values[i] != null)
    // `datum` is the hovered data row, so a formatter can show fields that are not plotted.
    .map((s) => ({ dataKey: s.dataKey, name: s.name ?? s.dataKey, value: s.values[i], color: seriesColor(s), datum: data[i] })), 'name')

  // Keyboard inspection (Recharts' accessibility layer): arrows step through the samples, Escape dismisses.
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      if (index != null) event.preventDefault()
      dismiss()
      return
    }
    const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!delta || !sampleCount) return
    event.preventDefault()
    cancelPendingFrame()
    const from = index ?? (delta > 0 ? -1 : sampleCount)
    const next = Math.max(0, Math.min(sampleCount - 1, from + delta))
    const keyboardY = plot.y + plot.height / 2
    tooltipYRef.current = keyboardY
    activeIndexRef.current = next
    if (tooltipRef.current) {
      tooltipRef.current.style.transform = tooltipTransform(x(next), keyboardY, width, svgHeight)
    }
    setActiveIndex((prev) => (prev === next ? prev : next))
    announce(tooltipText({ ...tooltip, label: categoryOf(next), payload: payloadAt(next) }))
  }
  const svgAccessibility = decorative ? {
    'aria-hidden': true,
  } : tooltip ? {
    role: 'application',
    tabIndex: 0,
    'aria-label': `${ariaLabel || 'Chart'}: use the left and right arrow keys to inspect samples and Escape to dismiss`,
    'aria-describedby': summaryId,
    onKeyDown,
    onBlur: dismiss,
  } : {
    role: 'img',
    'aria-label': ariaLabel || 'Chart',
    'aria-describedby': summaryId,
  }

  const payload = index == null ? [] : payloadAt(index)
  const activeX = index == null ? 0 : x(index)

  // Synchronize the ref-managed tooltip transform when active index or chart geometry changes
  // so live data ticks never overwrite the pointer's vertical coordinate.
  useLayoutEffect(() => {
    const node = tooltipRef.current
    if (!node) return
    if (index == null) {
      node.style.transform = ''
      return
    }
    const y = tooltipYRef.current ?? (plot.y + plot.height / 2)
    node.style.transform = tooltipTransform(activeX, y, width, svgHeight)
  }, [index, activeX, width, svgHeight, plot.y, plot.height])

  return (
    <>
      <svg width={width} height={svgHeight} className="cartesian-chart" {...svgAccessibility}>
        {axesLayer}
        {index != null && <line className="cursor" x1={activeX} x2={activeX} y1={plot.y} y2={plot.y + plot.height} stroke="#ccc" />}
        {children}
        {index != null && layers.filter((s) => s.values[index] != null).map((s) => (
          <circle key={s.dataKey} className="active-dot" cx={activeX} cy={s.scale(s.upper[index])} r={4} fill={seriesColor(s)} stroke="#fff" strokeWidth={2} />
        ))}
        {tooltip && (
          <rect
            ref={overlayNodeRef}
            className="overlay"
            x={plot.x}
            y={plot.y}
            width={plot.width}
            height={plot.height}
            fill="none"
            pointerEvents="all"
            onMouseEnter={onMouseEnter}
            onMouseMove={onMouseMove}
            onMouseLeave={onMouseLeave}
          />
        )}
      </svg>
      {tooltip && (
        <>
          <div
            ref={tooltipRef}
            className="pointer-events-none absolute left-0 top-0 z-10"
          >
            {index != null && <TooltipContent active label={categoryOf(index)} payload={payload} {...tooltip} />}
          </div>
          {/* Always mounted so the live region announces each inspected sample. */}
          <div className="sr-only" aria-live="polite"><span key={announcement.revision}>{announcement.text}</span></div>
        </>
      )}
    </>
  )
}

function Plot({
  width, height, data, margin: marginOverride, xAxis = {}, yAxes = [{}], series = [],
  referenceLines = [], grid, tooltip, legend, underlay, overlay, ariaLabel, decorative, summaryId,
}) {
  const clipId = svgId('plot-clip', useId())
  const plotClip = `url(#${clipId})`
  const [legendRef, legendSize] = useElementSize()
  const margin = { ...DEFAULT_MARGIN, ...marginOverride }
  const svgHeight = height - (legend ? legendSize.height || LEGEND_HEIGHT : 0)

  const geometry = useMemo(() => {
    const axes = yAxes.map((axis, i) => ({ id: i, orientation: 'left', width: Y_AXIS_WIDTH, ...axis }))
    const axisFor = (id) => axes.find((axis) => axis.id === id) ?? axes[0]
    const sideWidth = (side) => axes.filter((a) => a.orientation === side && !a.hide).reduce((sum, a) => sum + a.width, 0)
    const left = sideWidth('left')
    const plot = {
      x: margin.left + left,
      y: margin.top,
      width: Math.max(0, width - margin.left - margin.right - left - sideWidth('right')),
      height: Math.max(0, svgHeight - margin.top - margin.bottom - (xAxis.hide ? 0 : X_AXIS_HEIGHT)),
    }
    const x = pointScale(data.length, [plot.x, plot.x + plot.width])
    const resolved = resolveSeries(series, data)
    const yRange = [plot.y + plot.height, plot.y]
    const scales = new Map(axes.map((axis) => {
      const values = resolved
        .filter((s) => axisFor(s.yAxisId) === axis)
        .flatMap((s) => [...s.upper, ...(s.lower ?? [])])
        .filter((v) => v != null)
      return [axis, yScaleFor(axis, values, yRange)]
    }))
    const y = (id) => scales.get(axisFor(id))
    // A fixed domain that data may exceed clips its layers to the plot, as Recharts did.
    const clips = (id) => Boolean(axisFor(id).allowDataOverflow)
    // Explicit ticks are kept; generated ones are thinned so stacked labels never overlap.
    const tickSets = new Map(axes.map((axis) => {
      if (axis.ticks) return [axis, axis.ticks]
      const scale = scales.get(axis)
      const values = scale.ticks(TICK_COUNT)
      const fontSize = axis.tick?.fontSize ?? FONT_SIZE
      const kept = selectTicks(values.map(scale), values.map(() => fontSize), axis.interval)
      return [axis, kept.map((i) => values[i])]
    }))
    const yTicks = (id) => tickSets.get(axisFor(id))

    const xFontSize = xAxis.tick?.fontSize ?? FONT_SIZE
    const categoryOf = (i) => (xAxis.dataKey ? data[i]?.[xAxis.dataKey] : i)
    const xMeasured = new Map()
    const measureX = (i) => {
      let entry = xMeasured.get(i)
      if (entry) return entry
      const label = xAxis.tickFormatter ? xAxis.tickFormatter(categoryOf(i), i) : categoryOf(i)
      const width = labelWidth(label, xFontSize)
      // Edge labels slide inward to stay within the plot; collisions use the slid centres.
      const center = Math.min(Math.max(x(i), plot.x + width / 2), plot.x + plot.width - width / 2)
      entry = { label, width, center }
      xMeasured.set(i, entry)
      return entry
    }
    const xTicks = xAxis.hide ? [] : selectLazyTicks(data.length, x, measureX, xAxis.interval)
    const xLabel = (i) => measureX(i).label
    const xLabelDx = (i) => {
      const center = measureX(i).center
      return center === x(i) ? undefined : center - x(i)
    }

    const layers = resolved.map((s) => {
      const scale = y(s.yAxisId)
      const [d0, d1] = scale.domain()
      // Unstacked areas fill down to zero, or to the nearest domain edge when zero is off-axis.
      const base = scale(Math.max(Math.min(d0, d1), Math.min(0, Math.max(d0, d1))))
      const points = s.upper.map((v, i) => ({
        x: x(i),
        y1: v == null ? null : scale(v),
        y0: s.lower ? scale(s.lower[i]) : base,
      }))
      const shown = s.connectNulls ? points.filter((p) => p.y1 != null) : points
      const shape = { x: (p) => p.x, defined: (p) => p.y1 != null }
      return {
        ...s,
        scale,
        line: linePath(shown, { ...shape, y: (p) => p.y1 }),
        area: s.type === 'area' ? areaPath(shown, { ...shape, y0: (p) => p.y0, y1: (p) => p.y1 }) : null,
      }
    })
    return { axes, plot, x, y, clips, yTicks, layers, xLabel, xTicks, xLabelDx, xFontSize, categoryOf }
  }, [width, svgHeight, data, margin.top, margin.right, margin.bottom, margin.left, xAxis, yAxes, series])

  const { axes, plot, x, y, clips, yTicks, layers, xLabel, xTicks, xLabelDx, xFontSize } = geometry
  const context = useMemo(() => ({ plot, x, y }), [plot, x, y])
  const axesLayer = (
    <>
      {grid && (
        <Grid
          x={plot.x}
          y={plot.y}
          width={plot.width}
          height={plot.height}
          rows={yTicks(grid.yAxisId).map(y(grid.yAxisId))}
          columns={xTicks.map(x)}
          stroke={grid.stroke}
          strokeDasharray={grid.strokeDasharray}
        />
      )}
      {!xAxis.hide && (
        <Axis
          orient="bottom"
          transform={`translate(0,${plot.y + plot.height})`}
          scale={x}
          ticks={xTicks}
          format={xLabel}
          labelDx={xLabelDx}
          stroke={xAxis.stroke ?? AXIS_STROKE}
          textFill={xAxis.tick?.fill ?? xAxis.stroke ?? AXIS_STROKE}
          fontSize={xFontSize}
          tickSizeOuter={0}
          tickPadding={2}
          offset={0}
        />
      )}
      {axes.filter((axis) => !axis.hide).map((axis) => {
        const scale = y(axis.id)
        const right = axis.orientation === 'right'
        const stroke = axis.stroke ?? AXIS_STROKE
        return (
          <Axis
            key={axis.id}
            orient={right ? 'right' : 'left'}
            transform={`translate(${right ? plot.x + plot.width : plot.x},0)`}
            scale={scale}
            ticks={yTicks(axis.id)}
            format={axis.tickFormatter ?? String}
            stroke={stroke}
            textFill={axis.tick?.fill ?? stroke}
            fontSize={axis.tick?.fontSize ?? FONT_SIZE}
            tickSizeOuter={0}
            tickPadding={2}
            offset={0}
          />
        )
      })}
    </>
  )

  return (
    <ChartContext value={context}>
      <InteractiveSvg width={width} svgHeight={svgHeight} ariaLabel={ariaLabel} decorative={decorative} summaryId={summaryId}
        tooltip={tooltip} geometry={geometry} sampleCount={data.length} data={data} axesLayer={axesLayer}>
        <ClipRect id={clipId} x={plot.x} y={plot.y} width={plot.width} height={plot.height} />
        <g clipPath={clips() ? plotClip : undefined}>{underlay}</g>
        {layers.map((s) => (
          <g key={s.dataKey} className={`series series-${s.type ?? 'line'}`} clipPath={clips(s.yAxisId) ? plotClip : undefined}>
            {s.area && <path d={s.area} fill={s.fill ?? DEFAULT_COLOR} fillOpacity={s.fillOpacity ?? 0.6} stroke="none" />}
            <path d={s.line} fill="none" stroke={s.stroke ?? DEFAULT_COLOR} strokeWidth={s.strokeWidth ?? 1} strokeDasharray={s.strokeDasharray} />
          </g>
        ))}
        {referenceLines.map((line, i) => <ReferenceLine key={i} {...line} />)}
        {overlay}
      </InteractiveSvg>
      {legend && (
        <div ref={legendRef} className="chart-legend-box">
          <Legend
            items={sortBy(layers.map((s) => ({ key: s.dataKey, value: s.name ?? s.dataKey, color: seriesColor(s) })), 'value')}
            formatter={legend.formatter}
            style={legend.wrapperStyle}
          />
        </div>
      )}
    </ChartContext>
  )
}

/**
 * Responsive line/area chart over indexed categories — the subset of Recharts'
 * composed line/area chart the admin uses. `series` entries are { type: 'line' | 'area', dataKey,
 * name, stroke, fill, fillOpacity, strokeWidth, strokeDasharray, connectNulls, stackId,
 * yAxisId }; `yAxes` entries are { id, orientation, domain, allowDataOverflow, ticks,
 * tickFormatter, width, stroke, tick }. `underlay`/`overlay` are extra SVG layers drawn
 * below/above the series that read the shared scales through useChartContext().
 * `height` is a pixel height or "100%" of the parent. `ariaLabel` names the
 * interactive chart or exposes a static chart as a named image.
 */
export function CartesianChart({ height, dataAlternative, decorative = false, ...props }) {
  const summaryId = useId()
  const hasDataAlternative = Boolean(dataAlternative)
  return (
    <>
      <Responsive height={height} className="relative">
        {(size) => (
          <Plot
            {...size}
            {...props}
            decorative={decorative}
            summaryId={hasDataAlternative ? summaryId : undefined}
          />
        )}
      </Responsive>
      {hasDataAlternative && (
        <ChartDataAlternative
          summaryId={summaryId}
          summary={dataAlternative.summary}
          getTables={dataAlternative.getTables}
          pageSize={dataAlternative.pageSize}
          triggerLabel={dataAlternative.triggerLabel}
        />
      )}
    </>
  )
}
