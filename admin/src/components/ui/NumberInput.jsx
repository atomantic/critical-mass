import useNumericDraft from '../../hooks/useNumericDraft'

export default function NumberInput({ value, onChange, type = 'number', ...props }) {
  const { text, invalid, edit, endEdit } = useNumericDraft(value, onChange)

  return (
    <input
      {...props}
      type={type}
      value={text ?? value ?? ''}
      aria-invalid={invalid || props['aria-invalid']}
      onChange={event => edit(event.target)}
      onBlur={endEdit}
    />
  )
}
