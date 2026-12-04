const WRAPPER_STYLE = { margin: 0, padding: 10, backgroundColor: '#fff', border: '1px solid #ccc', whiteSpace: 'nowrap' }
const ITEM_STYLE = { display: 'block', paddingTop: 4, paddingBottom: 4 }

// Applies the caller's formatter; [value, name] pairs rename the row, a null value drops it.
function formatEntry(entry, index, formatter) {
  if (!formatter) return { ...entry, display: entry.value }
  const formatted = formatter(entry.value, entry.name, entry, index)
  const [display, name] = Array.isArray(formatted) ? formatted : [formatted, entry.name]
  return { ...entry, display, name }
}

/**
 * HTML tooltip body: a label line, then one "name : value" row per series. Renders
 * nothing while inactive or when every series is empty at the hovered point.
 */
export function TooltipContent({ active, label, payload, labelFormatter, formatter, contentStyle, labelStyle, separator = ' : ' }) {
  const entries = (payload || []).filter((entry) => entry?.value != null)
  if (!active || entries.length === 0) return null
  const rows = entries.map((entry, i) => formatEntry(entry, i, formatter)).filter((row) => row.display != null)
  return (
    <div className="chart-tooltip" style={{ ...WRAPPER_STYLE, ...contentStyle }}>
      <p style={{ margin: 0, ...labelStyle }}>{labelFormatter ? labelFormatter(label, entries) : label}</p>
      <ul style={{ padding: 0, margin: 0 }}>
        {rows.map((row) => (
          // A transparent series (e.g. the price line under Heikin-Ashi candles) still reads.
          <li key={row.dataKey} style={{ ...ITEM_STYLE, color: row.color === 'transparent' ? undefined : row.color }}>
            {row.name != null && <><span>{row.name}</span><span>{separator}</span></>}
            <span>{row.display}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
