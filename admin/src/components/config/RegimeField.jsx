import { DurationInput, FormCheckbox, FormInput, FormSelect } from '../ui/FormControls'
import ToggleSwitch from '../ui/ToggleSwitch'

// Existing hints can explain a bound in context. Other numeric fields get a
// range generated from the same rules the server applies on save.
function boundsHint(field) {
  if (field.type !== 'number') return ''
  if (field.hint?.includes('{min') && field.hint.includes('{max')) return ''
  const unit = field.input === 'duration' ? ' ms' : ''
  if (field.exclusiveMin) {
    const ceiling = field.max === Number.MAX_VALUE ? '' : ` and at most ${field.max}`
    return `Use more than ${field.min}${ceiling}${unit}.`
  }
  const range = field.max === Number.MAX_VALUE ? `${field.min} or more` : `${field.min} to ${field.max}`
  return `Use ${field.allowZero ? '0 or ' : ''}${range}${unit}.`
}

function punctuateHint(text) {
  const trimmed = text?.trim()
  if (!trimmed) return ''
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export default function RegimeField({ field, value, onChange, quoteCurrency, baseCurrency, preset = false, error }) {
  const tokens = { baseCurrency, quoteCurrency, default: field.default, min: field.min, max: field.max,
    minMinutes: field.min / 60000, maxMinutes: field.max / 60000, minSeconds: field.min / 1000 }
  const format = text => text?.replace(/\{(\w+)\}/g, (_, key) => String(tokens[key]))
  const label = format(field.label) + (field.labelDetail && !preset ? ` (${field.labelDetail})` : '')
  const hint = [punctuateHint(format(field.hint)), boundsHint(field)].filter(Boolean).join(' ')
  const props = { name: field.key, label, hint, error, value, onChange }

  if (field.input === 'duration') return <DurationInput {...props} />
  if (field.input === 'select') {
    // Explicit labels set display order. Additional enum values still get an option.
    const choices = [...new Set([...Object.keys(field.optionLabels ?? {}), ...field.enum])]
      .filter(choice => field.enum.includes(choice))
    return <FormSelect {...props} options={choices.map(value => ({ value, label: field.optionLabels?.[value] ?? value }))} />
  }
  if (field.input === 'toggle') {
    if (!field.checkbox) return <ToggleSwitch {...props} checked={Boolean(value)} />
    return <FormCheckbox name={field.key} label={label} hint={hint} error={error} checked={Boolean(value)} onChange={onChange} />
  }
  const changeNumber = (next, restored) => {
    // A value put back after an unreadable entry was not typed, so keep it exact.
    if (restored) return onChange(next)
    if (!preset && field.editDecimals !== undefined) {
      const scale = 10 ** field.editDecimals
      next = Math.round(next * scale) / scale
    }
    if (!preset && field.clampOnEdit) next = Math.max(field.min, Math.min(field.max, next))
    onChange(next)
  }
  return <FormInput {...props} type="number" onChange={changeNumber} />
}
