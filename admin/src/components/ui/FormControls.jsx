import NumberInput from './NumberInput'
import { useId, useRef, useState } from 'react'
import useNumericDraft from '../../hooks/useNumericDraft'
import { DURATION_UNITS, displayToMs, msToDisplay, pickDurationUnit } from '../../utils/duration.mjs'

const fieldStyles = {
  compact: {
    label: 'block text-xs text-gray-400 mb-1',
    input: 'px-2 py-1.5 bg-gray-700 border border-gray-400 rounded-sm text-sm text-white focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400 aria-invalid:border-red-500',
    hint: 'text-2xs text-gray-400 mt-0.5 leading-tight',
  },
  standard: {
    label: 'block text-sm font-medium text-gray-300 mb-1',
    input: 'px-3 py-2 bg-gray-700 border border-gray-400 rounded-lg text-white focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400 aria-invalid:border-red-500',
    hint: 'mt-1 text-xs text-gray-400',
  },
}

// The shared field classes, without a width: a caller adds its own layout
// (width, height, font) and never a second background, border, padding or text
// colour, because the stylesheet order, not the class order, picks the winner.
// eslint-disable-next-line react-refresh/only-export-components -- a pure class helper shared with raw inputs
export function inputClassName(density = 'compact') {
  return fieldStyles[density].input
}

// Shared checkbox styling with >= 3.0:1 unchecked border, checked fill, checkmark,
// and focus-visible ring, while falling back to native rendering in forced-colors mode.
// eslint-disable-next-line react-refresh/only-export-components -- a pure class helper shared with raw checkboxes
export function checkboxClassName() {
  return [
    'form-checkbox w-4 h-4 shrink-0 appearance-none forced-colors:appearance-auto rounded-sm',
    'bg-gray-900 border border-gray-500',
    'checked:bg-cyan-600 checked:border-cyan-600',
    'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-400',
    'disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer transition-colors',
  ].join(' ')
}

const joinClasses = (...parts) => parts.filter(Boolean).join(' ')

export function FormCheckbox({
  id, name, label, hint, checked, onChange, disabled = false,
  className = '', controlClassName = '', labelClassName = '', density = 'compact', ...inputProps
}) {
  const generatedId = useId()
  const checkboxId = id ?? generatedId
  const hintId = `${checkboxId}-hint`
  const styles = fieldStyles[density]
  return (
    <div className={className}>
      <div className="flex items-center gap-2">
        <input
          id={checkboxId}
          name={name}
          type="checkbox"
          checked={Boolean(checked)}
          disabled={disabled}
          aria-describedby={hint ? hintId : undefined}
          onChange={event => onChange(event.target.checked)}
          className={joinClasses(checkboxClassName(), controlClassName)}
          {...inputProps}
        />
        <label
          htmlFor={checkboxId}
          className={joinClasses(
            'text-sm text-gray-300 select-none',
            disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer hover:text-white',
            labelClassName,
          )}
        >
          {label}
        </label>
      </div>
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}

export function FormInput({
  id, name, label, hint, value, onChange, type = 'text', className = '', controlClassName = '',
  readOnly = false, density = 'compact', rawNumber = false, multiline = false, ...inputProps
}) {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const hintId = `${inputId}-hint`
  const styles = fieldStyles[density]
  const numeric = type === 'number' && !rawNumber
  const Control = multiline ? 'textarea' : numeric ? NumberInput : 'input'
  const decimalText = numeric && density === 'compact'
  return (
    <div className={className}>
      <label htmlFor={inputId} className={styles.label}>{label}</label>
      <Control
        id={inputId}
        name={name}
        type={multiline ? undefined : decimalText ? 'text' : type}
        inputMode={decimalText ? 'decimal' : undefined}
        aria-describedby={hint ? hintId : undefined}
        value={value ?? ''}
        readOnly={readOnly}
        onChange={numeric ? onChange : event => { if (!readOnly) onChange(event.target.value) }}
        className={joinClasses('w-full', inputClassName(density), controlClassName, readOnly && 'opacity-70 cursor-not-allowed')}
        {...inputProps}
      />
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}

export function FormSelect({ id, name, label, hint, value, onChange, options, className = '', controlClassName = '', density = 'compact', ...inputProps }) {
  const generatedId = useId()
  const selectId = id ?? generatedId
  const hintId = `${selectId}-hint`
  const styles = fieldStyles[density]
  return (
    <div className={className}>
      <label htmlFor={selectId} className={styles.label}>{label}</label>
      <select
        id={selectId}
        name={name}
        aria-describedby={hint ? hintId : undefined}
        value={value ?? options[0]?.value}
        onChange={event => onChange(event.target.value)}
        className={joinClasses('w-full', inputClassName(density), controlClassName)}
        {...inputProps}
      >
        {options.map(opt => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}

// Millisecond setting entered as seconds or minutes. The value in and out is
// always milliseconds, so the saved payload is unchanged. Like FormInput's
// number mode it keeps the raw text while editing and commits only complete
// numbers.
export function DurationInput({ name, label, hint, value, onChange, className = '', density = 'compact' }) {
  const styles = fieldStyles[density]
  const inputId = useId()
  const hintId = `${inputId}-hint`
  const [unit, setUnit] = useState(() => pickDurationUnit(value))
  const pickedRef = useRef(false)
  const emittedRef = useRef(value)
  const { text, invalid, edit, endEdit } = useNumericDraft(value, (next, restored) => {
    const ms = restored ? next : displayToMs(next, unit)
    emittedRef.current = ms
    onChange(ms)
  })
  // A value that did not come from this input (Reset, reload) re-picks the unit
  // unless the operator chose one explicitly.
  if (value !== emittedRef.current) {
    emittedRef.current = value
    if (!pickedRef.current && text == null) {
      const next = pickDurationUnit(value)
      if (next !== unit) setUnit(next)
    }
  }
  const display = text ?? msToDisplay(value, unit)
  return (
    <div className={className}>
      <label htmlFor={inputId} className={styles.label}>{label}</label>
      <div className="flex gap-1">
        <input
          id={inputId}
          name={name}
          type="text"
          inputMode="decimal"
          aria-describedby={hint ? hintId : undefined}
          aria-invalid={invalid || undefined}
          value={display}
          onChange={e => edit(e.target)}
          onBlur={endEdit}
          className={joinClasses(inputClassName(density), 'min-w-0 flex-1')}
        />
        <select
          aria-label={`${label} unit`}
          value={unit}
          onChange={(e) => { pickedRef.current = true; endEdit(); setUnit(e.target.value) }}
          className={inputClassName(density)}
        >
          {DURATION_UNITS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
        </select>
      </div>
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}
