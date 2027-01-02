import { CHECKBOX_TARGET } from './touchTarget'
import NumberInput, { INVALID_NUMBER_MESSAGE } from './NumberInput'
import { useEffect, useId, useRef, useState } from 'react'
import useNumericDraft from '../../hooks/useNumericDraft'
import { DURATION_UNITS, displayToMs, msToDisplay, pickDurationUnit } from '../../utils/duration.mjs'

const fieldStyles = {
  compact: {
    label: 'block text-xs text-gray-400 mb-1',
    input: 'px-2 py-1.5 bg-gray-700 border border-gray-400 rounded-sm text-sm text-white focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400 aria-invalid:border-red-500',
    inputModified: 'px-2 py-1.5 bg-amber-950/40 border border-amber-400 rounded-sm text-sm text-white focus:outline-hidden focus:border-amber-300 focus-visible:ring-2 focus-visible:ring-amber-400 aria-invalid:border-red-500',
    hint: 'text-2xs text-gray-400 mt-0.5 leading-tight',
    error: 'text-2xs text-red-400 mt-0.5 leading-tight',
  },
  standard: {
    label: 'block text-sm font-medium text-gray-300 mb-1',
    input: 'px-3 py-2 bg-gray-700 border border-gray-400 rounded-lg text-white focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400 aria-invalid:border-red-500',
    inputModified: 'px-3 py-2 bg-amber-950/40 border border-amber-400 rounded-lg text-white focus:outline-hidden focus:border-amber-300 focus-visible:ring-2 focus-visible:ring-amber-400 aria-invalid:border-red-500',
    hint: 'mt-1 text-xs text-gray-400',
    error: 'mt-1 text-xs text-red-400',
  },
}

// The shared field classes, without a width: a caller adds its own layout
// (width, height, font) and never a second background, border, padding or text
// colour, because the stylesheet order, not the class order, picks the winner.
// eslint-disable-next-line react-refresh/only-export-components -- a pure class helper shared with raw inputs
export function inputClassName(density = 'compact', modified = false) {
  return modified ? fieldStyles[density].inputModified : fieldStyles[density].input
}

// Shared checkbox styling with >= 3.0:1 unchecked border, checked fill, checkmark,
// and focus-visible ring, while falling back to native rendering in forced-colors mode.
// eslint-disable-next-line react-refresh/only-export-components -- a pure class helper shared with raw checkboxes
export function checkboxClassName() {
  return [
    `form-checkbox w-6 h-6 ${CHECKBOX_TARGET} appearance-none forced-colors:appearance-auto rounded-sm`,
    'bg-gray-900 border border-gray-500',
    'checked:bg-cyan-600 checked:border-cyan-600',
    'indeterminate:bg-cyan-600 indeterminate:border-cyan-600',
    'focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-400',
    'disabled:opacity-50 disabled:border-dashed disabled:border-gray-600 disabled:bg-gray-800/40 disabled:cursor-not-allowed cursor-pointer transition-colors',
  ].join(' ')
}

const joinClasses = (...parts) => parts.filter(Boolean).join(' ')
const joinIds = (...ids) => ids.filter(Boolean).join(' ') || undefined

export function FormFieldset({
  legend,
  children,
  variant = 'plain',
  padding = 'p-3',
  className = '',
  legendClassName = '',
  ...fieldsetProps
}) {
  const baseClass = variant === 'card'
    ? joinClasses('min-w-0 rounded-sm border [&>*:not(legend)]:clear-both', padding)
    : 'min-w-0 border-0 p-0'
  const legendTokens = legendClassName.trim().split(/\s+/).filter(Boolean)
  const isVisuallyHidden = legendTokens.includes('sr-only') && !legendTokens.some(token => token.endsWith('not-sr-only'))
  const baseLegendClass = isVisuallyHidden
    ? ''
    : variant === 'card'
      ? 'float-left w-full p-0 mb-2 text-xs font-medium'
      : 'w-full p-0 text-sm font-medium text-gray-400'
  return (
    <fieldset className={joinClasses(baseClass, className)} {...fieldsetProps}>
      <legend className={joinClasses(baseLegendClass, legendClassName)}>{legend}</legend>
      {children}
    </fieldset>
  )
}

export function FormCheckbox({
  id, name, label, hint, error, checked, indeterminate = false, onChange, disabled = false,
  disabledReason, className = '', controlClassName = '', labelClassName = '', density = 'compact',
  'aria-describedby': ariaDescribedBy, title, ...inputProps
}) {
  const generatedId = useId()
  const checkboxId = id ?? generatedId
  const hintId = `${checkboxId}-hint`
  const errorId = `${checkboxId}-error`
  const disabledReasonId = `${checkboxId}-disabled-reason`
  const styles = fieldStyles[density]
  const inputRef = useRef(null)
  const isSrOnly = labelClassName.trim().split(/\s+/).includes('sr-only')
  const activeDisabledReason = disabled && typeof disabledReason === 'string' && disabledReason.trim()
    ? disabledReason.trim()
    : null
  const resolvedTitle = activeDisabledReason ?? title
  const describedBy = joinIds(ariaDescribedBy, activeDisabledReason && disabledReasonId, hint && hintId, error && errorId)
  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = Boolean(indeterminate)
  }, [indeterminate])
  return (
    <div className={className}>
      <div
        title={activeDisabledReason ?? undefined}
        className={joinClasses(
          isSrOnly ? 'inline-flex items-center' : 'flex items-center gap-2',
          disabled && 'cursor-not-allowed',
        )}
      >
        <input
          ref={inputRef}
          id={checkboxId}
          name={name}
          type="checkbox"
          checked={Boolean(checked)}
          disabled={disabled}
          title={resolvedTitle}
          aria-describedby={describedBy}
          aria-invalid={error ? true : undefined}
          onChange={event => onChange(event.target.checked)}
          className={joinClasses(checkboxClassName(), controlClassName)}
          {...inputProps}
        />
        <label
          htmlFor={checkboxId}
          className={isSrOnly ? labelClassName : joinClasses(
            'inline-flex items-center min-h-11 md:pointer-fine:min-h-6 text-sm text-gray-300 select-none',
            disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer hover:text-white',
            labelClassName,
          )}
        >
          <span>{label}</span>
        </label>
        {activeDisabledReason && (
          <span id={disabledReasonId} className="sr-only">
            {activeDisabledReason}
          </span>
        )}
      </div>
      {error && <div id={errorId} className={styles.error}>{error}</div>}
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}

export function FormInput({
  id, name, label, hint, error, errorRole, value, onChange, type = 'text', className = '', controlClassName = '',
  labelClassName = '', prefix = null, suffix = null,
  readOnly = false, density = 'compact', rawNumber = false, multiline = false, modified = false,
  'aria-describedby': ariaDescribedBy, 'aria-invalid': ariaInvalid, ...inputProps
}) {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const hintId = `${inputId}-hint`
  const errorId = `${inputId}-error`
  const styles = fieldStyles[density]
  const numeric = type === 'number' && !rawNumber
  const Control = multiline ? 'textarea' : numeric ? NumberInput : 'input'
  const decimalText = numeric && density === 'compact'
  const resizeClass = multiline && !/\bresize-/.test(controlClassName) ? 'resize-y' : ''
  const defaultRows = multiline && inputProps.rows == null ? 4 : undefined
  const describedBy = numeric
    ? joinIds(ariaDescribedBy, hint && hintId)
    : joinIds(ariaDescribedBy, hint && hintId, error && errorId)
  const hasAffix = Boolean(prefix || suffix)
  const control = (
    <Control
      id={inputId}
      name={name}
      type={multiline ? undefined : decimalText ? 'text' : type}
      inputMode={decimalText ? 'decimal' : undefined}
      rows={defaultRows}
      aria-describedby={describedBy}
      aria-invalid={error ? true : ariaInvalid}
      value={value ?? ''}
      readOnly={readOnly}
      onChange={numeric ? onChange : event => { if (!readOnly) onChange(event.target.value) }}
      className={joinClasses(hasAffix ? 'flex-1 min-w-0' : 'w-full', inputClassName(density, modified), resizeClass, controlClassName, readOnly && 'opacity-70 cursor-not-allowed')}
      {...(numeric ? { error, errorRole, errorClassName: styles.error } : {})}
      {...inputProps}
    />
  )
  return (
    <div className={className}>
      <label htmlFor={inputId} className={joinClasses(styles.label, labelClassName)}>{label}</label>
      {hasAffix ? (
        <div className="flex items-center gap-2">
          {prefix && <span className="text-gray-400 text-sm shrink-0">{prefix}</span>}
          {control}
          {suffix && <span className="text-gray-400 text-sm shrink-0">{suffix}</span>}
        </div>
      ) : control}
      {!numeric && error && <div id={errorId} role={errorRole} className={styles.error}>{error}</div>}
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}

export function FormSelect({
  id, name, label, hint, error, errorRole, value, onChange, options, className = '', controlClassName = '',
  labelClassName = '', density = 'compact', layout = 'stacked', 'aria-describedby': ariaDescribedBy, 'aria-invalid': ariaInvalid, ...inputProps
}) {
  const generatedId = useId()
  const selectId = id ?? generatedId
  const hintId = `${selectId}-hint`
  const errorId = `${selectId}-error`
  const styles = fieldStyles[density]
  const describedBy = joinIds(ariaDescribedBy, hint && hintId, error && errorId)
  const inline = layout === 'inline'
  const isSrOnly = labelClassName.trim().split(/\s+/).includes('sr-only')
  const inlineLabelClass = density === 'standard'
    ? 'text-sm font-medium text-gray-300 shrink-0'
    : 'text-xs text-gray-400 shrink-0'
  const selectElement = (
    <select
      id={selectId}
      name={name}
      aria-describedby={describedBy}
      aria-invalid={error ? true : ariaInvalid}
      value={value ?? options[0]?.value}
      onChange={event => onChange(event.target.value)}
      className={joinClasses(!inline && 'w-full', inputClassName(density), controlClassName)}
      {...inputProps}
    >
      {options.map(opt => (
        <option key={opt.value} value={opt.value}>{opt.label}</option>
      ))}
    </select>
  )
  return (
    <div className={className}>
      {inline ? (
        <div className={isSrOnly ? 'flex items-center' : 'flex items-center gap-2'}>
          <label htmlFor={selectId} className={isSrOnly ? labelClassName : joinClasses(inlineLabelClass, labelClassName)}>{label}</label>
          {selectElement}
        </div>
      ) : (
        <>
          <label htmlFor={selectId} className={isSrOnly ? labelClassName : joinClasses(styles.label, labelClassName)}>{label}</label>
          {selectElement}
        </>
      )}
      {error && <div id={errorId} role={errorRole} className={styles.error}>{error}</div>}
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}

// Millisecond setting entered as seconds or minutes. The value in and out is
// always milliseconds, so the saved payload is unchanged. Like FormInput's
// number mode it keeps the raw text while editing and commits only complete
// numbers.
export function DurationInput({
  id, name, label, hint, error, errorRole, value, onChange, className = '', controlClassName = '',
  selectClassName = '', labelClassName = '', density = 'compact', modified = false,
  'aria-describedby': ariaDescribedBy, 'aria-invalid': ariaInvalid,
}) {
  const styles = fieldStyles[density]
  const generatedId = useId()
  const inputId = id ?? generatedId
  const hintId = `${inputId}-hint`
  const errorId = `${inputId}-error`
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
  const activeError = invalid ? INVALID_NUMBER_MESSAGE : error
  const describedBy = joinIds(ariaDescribedBy, hint && hintId, activeError && errorId)
  return (
    <div className={className}>
      <label htmlFor={inputId} className={joinClasses(styles.label, labelClassName)}>{label}</label>
      <div className="flex items-center gap-1 min-w-0">
        <input
          id={inputId}
          name={name}
          type="text"
          inputMode="decimal"
          aria-describedby={describedBy}
          aria-invalid={activeError ? true : ariaInvalid}
          value={display}
          onChange={e => edit(e.target)}
          onBlur={endEdit}
          className={joinClasses(inputClassName(density, modified), 'w-full min-w-0 flex-1', controlClassName)}
        />
        <select
          aria-label={`${label} unit`}
          value={unit}
          onChange={(e) => { pickedRef.current = true; endEdit(); setUnit(e.target.value) }}
          className={joinClasses(inputClassName(density, modified), 'shrink-0', selectClassName)}
        >
          {DURATION_UNITS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
        </select>
      </div>
      {activeError && <div id={errorId} role={errorRole} className={styles.error}>{activeError}</div>}
      {hint && <div id={hintId} className={styles.hint}>{hint}</div>}
    </div>
  )
}
