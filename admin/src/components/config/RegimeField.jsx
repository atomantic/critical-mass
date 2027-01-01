import { DurationInput, FormCheckbox, FormInput, FormSelect } from '../ui/FormControls'
import ToggleSwitch from '../ui/ToggleSwitch'
import { formatDurationBound, validateNumericField } from '../../utils/formValidation.mjs'
import { formatRegimeFieldHint, interpolateRegimeFieldText } from '../../utils/regimeFieldHint.mjs'

export default function RegimeField({ field, value, onChange, quoteCurrency, baseCurrency, preset = false, error }) {
  const context = { baseCurrency, quoteCurrency }
  const label = interpolateRegimeFieldText(field.label, field, context) + (field.labelDetail && !preset ? ` (${field.labelDetail})` : '')
  const hint = formatRegimeFieldHint(field, context)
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
