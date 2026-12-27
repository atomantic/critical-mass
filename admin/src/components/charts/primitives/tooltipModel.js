// Applies the caller's formatter; [value, name] pairs rename the row, a null value drops it.
function formatEntry(entry, index, formatter) {
  if (!formatter) return { ...entry, display: entry.value }
  const formatted = formatter(entry.value, entry.name, entry, index)
  const [display, name] = Array.isArray(formatted) ? formatted : [formatted, entry.name]
  return { ...entry, display, name }
}

/** The formatted title and rows, or null when every series is empty at the point. */
export function tooltipModel({ label, payload, labelFormatter, formatter }) {
  const entries = (payload || []).filter((entry) => entry?.value != null)
  if (entries.length === 0) return null
  return {
    title: labelFormatter ? labelFormatter(label, entries) : label,
    rows: entries.map((entry, i) => formatEntry(entry, i, formatter)).filter((row) => row.display != null),
  }
}

/** The tooltip's content as one plain string, for screen-reader announcements. */
export function tooltipText({ separator = ' : ', ...props }) {
  const model = tooltipModel(props)
  if (!model) return ''
  const rows = model.rows.map((row) => (row.name != null ? `${row.name}${separator}${row.display}` : `${row.display}`))
  return [model.title, ...rows].join(', ')
}
