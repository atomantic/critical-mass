import { DurationInput, FormCheckbox, FormInput, FormSelect } from '../ui/FormControls'
import ToggleSwitch from '../ui/ToggleSwitch'
import { formatRegimeFieldHint, interpolateRegimeFieldText } from '../../utils/regimeFieldHint.mjs'

export default function RegimeField({ field, value, onChange, quoteCurrency, baseCurrency, error }) {
  const context = { baseCurrency, quoteCurrency }
  const label = interpolateRegimeFieldText(field.label, field, context) + (field.labelDetail ? ` (${field.labelDetail})` : '')
  const hint = formatRegimeFieldHint(field, context)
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
  return <FormInput {...props} type="number" onChange={next => onChange(next)} />
}
