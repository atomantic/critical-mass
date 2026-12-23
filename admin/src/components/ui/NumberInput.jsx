import { useId } from 'react'
import useNumericDraft from '../../hooks/useNumericDraft'

export const INVALID_NUMBER_MESSAGE = 'Enter a valid number.'

export default function NumberInput({
  id,
  value,
  onChange,
  type = 'number',
  error,
  invalidMessage = INVALID_NUMBER_MESSAGE,
  errorClassName = 'text-2xs text-red-400 mt-0.5 leading-tight',
  errorRole,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...props
}) {
  const generatedId = useId()
  const inputId = id ?? generatedId
  const errorId = `${inputId}-error`
  const { text, invalid, edit, endEdit } = useNumericDraft(value, onChange)
  const activeError = invalid ? invalidMessage : error
  const describedBy = [ariaDescribedBy, activeError && errorId].filter(Boolean).join(' ') || undefined

  return (
    <>
      <input
        {...props}
        id={id}
        type={type}
        value={text ?? value ?? ''}
        aria-invalid={activeError ? true : ariaInvalid}
        aria-describedby={describedBy}
        onChange={event => edit(event.target)}
        onBlur={endEdit}
      />
      {activeError && (
        <div id={errorId} role={errorRole} className={errorClassName}>
          {activeError}
        </div>
      )}
    </>
  )
}
