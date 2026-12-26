import IconButton from './IconButton'
import { inputClassName } from './FormControls'

export default function ClearableFilterInput({
  value,
  onChange,
  onClear,
  type = 'text',
  placeholder = 'Filter…',
  clearLabel = 'Clear filter',
  clearTitle = 'Clear filter',
  className = '',
  inputClass = '',
  'aria-label': ariaLabel = 'Filter',
  ...rest
}) {
  const hasValue = Boolean(value)
  const handleClear = () => {
    if (onClear) onClear()
    else onChange('')
  }

  return (
    <div className={`relative flex items-center ${className}`.trim()}>
      <input
        aria-label={ariaLabel}
        type={type}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className={[
          inputClassName('compact'),
          'w-full',
          type === 'search' ? '[&::-webkit-search-cancel-button]:hidden' : '',
          hasValue ? 'pr-8' : '',
          inputClass,
        ].filter(Boolean).join(' ')}
        {...rest}
      />
      {hasValue && (
        <IconButton
          label={clearLabel}
          title={clearTitle}
          variant="quiet"
          size="xs"
          onClick={handleClear}
          className="absolute right-0.5 text-gray-400 hover:text-white"
        >
          ✕
        </IconButton>
      )}
    </div>
  )
}
