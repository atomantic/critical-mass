import Button from './Button'

/**
 * Shared icon-only button wrapping Button. Enforces a non-empty accessible
 * label for screen readers while hiding decorative icon glyphs/SVGs from the
 * accessibility tree.
 */
export default function IconButton({
  label,
  title,
  variant = 'quiet',
  size = 'icon',
  touchTarget = 'responsive',
  className = '',
  children,
  ...rest
}) {
  const accessibleLabel = typeof label === 'string' ? label.trim() : ''
  if (!accessibleLabel) {
    throw new Error('IconButton requires a non-empty label prop')
  }
  if (size === 'inline') {
    throw new Error('IconButton does not support size="inline"; icon buttons must preserve minimum touch-target sizing')
  }

  return (
    <Button
      variant={variant}
      size={size}
      touchTarget={touchTarget}
      title={title}
      className={className}
      {...rest}
      aria-label={accessibleLabel}
    >
      <span aria-hidden="true">{children}</span>
    </Button>
  )
}
