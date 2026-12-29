import Button from './Button'

/**
 * Shared segmented selection control. Renders a labelled role="group" with
 * native Button items that expose selection state via aria-pressed.
 */
export default function SegmentedControl({
  label,
  options,
  value,
  onChange,
  activeVariant = 'primary',
  inactiveVariant = 'secondary',
  size = 'sm',
  touchTarget,
  className = 'flex gap-2',
  buttonClassName = '',
  ...rest
}) {
  const groupLabel = typeof label === 'string' ? label.trim() : ''
  if (!groupLabel) {
    throw new Error('SegmentedControl requires a non-empty label prop')
  }

  return (
    <div role="group" aria-label={groupLabel} className={className} {...rest}>
      {options.map((option) => {
        const isSelected = option.value === value
        return (
          <Button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            variant={isSelected ? activeVariant : inactiveVariant}
            size={size}
            touchTarget={touchTarget}
            className={buttonClassName}
            aria-pressed={isSelected}
            disabled={option.disabled}
          >
            {option.label}
          </Button>
        )
      })}
    </div>
  )
}
