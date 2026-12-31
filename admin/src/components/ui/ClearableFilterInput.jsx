import { useMemo, useRef } from 'react'
import IconButton from './IconButton'
import { inputClassName } from './FormControls'

// Combines object and callback refs into one callback ref. A callback ref's
// cleanup return value is honored (React 19); a callback ref without one is
// called with null on detach, matching React's own behavior.
function mergeRefs(...refs) {
  return node => {
    const cleanups = refs.map(ref => {
      if (typeof ref === 'function') {
        const cleanup = ref(node)
        return typeof cleanup === 'function' ? cleanup : () => ref(null)
      }
      if (ref) ref.current = node
      return () => {
        if (ref) ref.current = null
      }
    })
    return () => cleanups.forEach(cleanup => cleanup())
  }
}

export default function ClearableFilterInput({
  value,
  onChange,
  onClear,
  showClear = false,
  type = 'text',
  placeholder = 'Filter…',
  clearLabel = 'Clear filter',
  clearTitle = 'Clear filter',
  className = '',
  inputClass = '',
  'aria-label': ariaLabel,
  ref: forwardedRef,
  ...rest
}) {
  const inputRef = useRef(null)
  // Stable while the caller's ref is stable, so a callback ref is not re-run each render.
  const composedRef = useMemo(() => mergeRefs(inputRef, forwardedRef), [forwardedRef])
  const hasValue = Boolean(value) || Boolean(showClear)
  const resolvedAriaLabel = ariaLabel ?? (rest.id || rest['aria-labelledby'] ? undefined : 'Filter')
  const handleClear = () => {
    if (onClear) onClear()
    else onChange('')
    // The inline clear button unmounts once the value empties, so keep focus on the field.
    inputRef.current?.focus()
  }

  return (
    <div className={`relative flex items-center ${className}`.trim()}>
      <input
        ref={composedRef}
        aria-label={resolvedAriaLabel}
        type={type}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className={[
          inputClassName('compact'),
          'w-full',
          type === 'search' ? '[&::-webkit-search-cancel-button]:hidden' : '',
          'min-h-11 md:pointer-fine:min-h-0',
          hasValue ? 'pr-11 md:pointer-fine:pr-8' : '',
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
          className="absolute right-0 md:pointer-fine:right-0.5 text-gray-400 hover:text-white"
        >
          ✕
        </IconButton>
      )}
    </div>
  )
}
