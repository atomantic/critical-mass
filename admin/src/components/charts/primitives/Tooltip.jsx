import { CHART_CONTRAST } from '../chartStyles'

const WRAPPER_STYLE = {
  margin: 0,
  padding: 10,
  backgroundColor: '#fff',
  border: '1px solid #ccc',
  color: CHART_CONTRAST.tooltipLightText,
  whiteSpace: 'nowrap',
}
const ITEM_STYLE = { display: 'flex', alignItems: 'center', gap: 6, paddingTop: 4, paddingBottom: 4 }
const SWATCH_STYLE = { display: 'inline-block', width: 8, height: 8, borderRadius: '9999px', flexShrink: 0 }

function parseRgb(color) {
  if (typeof color !== 'string') return null
  const trimmed = color.trim()
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed)
  if (hex) {
    const raw = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1]
    const n = parseInt(raw, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  return null
}

function isDarkSurface(color) {
  const rgb = parseRgb(color)
  if (!rgb) return false
  const channel = (v) => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  }
  const luminance = 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
  return luminance < 0.18
}

function resolveTooltipTextColor(contentStyle) {
  if (contentStyle?.color) return contentStyle.color
  const bg = contentStyle?.backgroundColor ?? WRAPPER_STYLE.backgroundColor
  return isDarkSurface(bg) ? CHART_CONTRAST.tooltipText : CHART_CONTRAST.tooltipLightText
}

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
  const textColor = resolveTooltipTextColor(contentStyle)
  return (
    <div className="chart-tooltip" style={{ ...WRAPPER_STYLE, ...contentStyle, color: textColor }}>
      <p style={{ margin: 0, ...labelStyle }}>{labelFormatter ? labelFormatter(label, entries) : label}</p>
      <ul style={{ padding: 0, margin: 0, listStyle: 'none' }}>
        {rows.map((row) => (
          // A transparent series (e.g. the price line under Heikin-Ashi candles) omits the swatch and still reads.
          <li key={row.dataKey} style={{ ...ITEM_STYLE, color: textColor }}>
            {row.color && row.color !== 'transparent' && (
              <span aria-hidden="true" style={{ ...SWATCH_STYLE, backgroundColor: row.color }} />
            )}
            <span>
              {row.name != null && <><span>{row.name}</span><span>{separator}</span></>}
              <span>{row.display}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
