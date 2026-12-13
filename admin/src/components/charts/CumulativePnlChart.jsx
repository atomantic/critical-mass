import { quoteFormatters, formatDateTime } from '../../utils/format.mjs'
import { memo, useState, useMemo } from 'react'
import { buildPnlGeometry, PNL_VIEW } from './cumulativePnlGeometry'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'

// Bounded SVG line chart of cumulative P&L with a native range input for
// touch/keyboard point selection. Read-only: selection never mutates anything.
function CumulativePnlChart({ points, quoteCurrency = 'USD' }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const geo = useMemo(() => buildPnlGeometry(points), [points])
  const [selected, setSelected] = useState(null)
  const n = geo.coords.length
  if (n === 0) return null
  const idx = Math.min(selected ?? n - 1, n - 1)
  const sel = geo.coords[idx]
  const { width, height } = PNL_VIEW
  const last = geo.coords[n - 1]

  return (
    <div>
      <div className="h-32 w-full">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="w-full h-full block"
          role="img"
          aria-label={`Cumulative P&L line chart, ${n} points, latest ${formatMoney(last.v)}`}
        >
          <line x1="0" x2={width} y1={geo.zeroY} y2={geo.zeroY} stroke="#4b5563" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          {n > 1 && (
            <path d={geo.path} fill="none" stroke={last.v >= 0 ? '#22c55e' : '#ef4444'} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          )}
          <circle cx={sel.x} cy={sel.y} r="4" fill="#60a5fa" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      {n > 1 && (
        <input
          type="range"
          min={0}
          max={n - 1}
          step={1}
          value={idx}
          onChange={e => setSelected(Number(e.target.value))}
          aria-label="Select cumulative P&L point"
          aria-valuetext={`${formatDateTime(sel.t, 'local')}: ${formatMoney(sel.v)}`}
          className="w-full h-11 mt-1 cursor-pointer"
        />
      )}
      <div className="text-xs text-gray-300 mt-1" aria-live="polite">
        {formatDateTime(sel.t, 'local')}: <span className={pnlColorClass(sel.v)}>{formatMoney(sel.v)}</span>
      </div>
    </div>
  )
}

export default memo(CumulativePnlChart)
