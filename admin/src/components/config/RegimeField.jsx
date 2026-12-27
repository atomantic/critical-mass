import { DurationInput, FormCheckbox, FormInput, FormSelect } from '../ui/FormControls'
import ToggleSwitch from '../ui/ToggleSwitch'
import { MAX_TIMER_DELAY_MS } from '../../../../shared/regime-fields.mjs'
import { formatDurationBound, validateNumericField } from '../../utils/formValidation.mjs'

// Existing hints can explain a bound in context. Other numeric fields get a
// range generated from the same rules the server applies on save.
function boundsHint(field) {
  if (field.type !== 'number') return ''
  if (field.hint?.includes('{min') && field.hint.includes('{max')) return ''
  // Duration boxes take seconds or minutes, so their bounds carry units. The
  // longest timer delay is a runtime ceiling, not a limit worth showing.
  const isDuration = field.input === 'duration'
  const show = isDuration ? formatDurationBound : String
  const unbounded = field.max === Number.MAX_VALUE || (isDuration && field.max === MAX_TIMER_DELAY_MS)
  if (field.exclusiveMin) {
    const ceiling = unbounded ? '' : ` and at most ${show(field.max)}`
    return `Use more than ${show(field.min)}${ceiling}.`
  }
  const range = unbounded ? `${show(field.min)} or more` : `${show(field.min)} to ${show(field.max)}`
  return `Use ${field.allowZero ? '0 or ' : ''}${range}.`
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
  const clientError = preset && field.type === 'number'
    ? validateNumericField(value, field.input === 'duration'
      ? { ...field, formatValue: formatDurationBound, noun: 'duration' }
      : field)
    : null
  const activeError = clientError || error
  const props = { name: field.key, label, hint, error: activeError, value, onChange }

  if (field.input === 'duration') return <DurationInput {...props} />
  if (field.input === 'select') {
    // Explicit labels set display order. Additional enum values still get an option.
    const choices = [...new Set([...Object.keys(field.optionLabels ?? {}), ...field.enum])]
      .filter(choice => field.enum.includes(choice))
    return <FormSelect {...props} options={choices.map(value => ({ value, label: field.optionLabels?.[value] ?? value }))} />
  }
  if (field.input === 'toggle') {
    if (!field.checkbox) return <ToggleSwitch {...props} checked={Boolean(value)} />
    return <FormCheckbox name={field.key} label={label} hint={hint} error={activeError} checked={Boolean(value)} onChange={onChange} />
  }
  return <FormInput {...props} type="number" onChange={next => onChange(next)} />
}
