import { useCallback, useSyncExternalStore } from 'react'

function getMinWidthSnapshot(minWidth) {
  if (typeof window === 'undefined') return true
  const remQuery = `(min-width: ${minWidth / 16}rem)`
  const mediaMatches = typeof window.matchMedia === 'function'
    ? window.matchMedia(remQuery).matches
    : true
  return mediaMatches && window.innerWidth >= minWidth
}

/**
 * Tracks a responsive min-width breakpoint (matching Tailwind's `sm:` 40rem/640px
 * or `md:` 48rem/768px breakpoints) via matchMedia and window.innerWidth so both
 * browser font-size scaling and jsdom viewport resize tests stay in sync.
 */
export default function useMinWidth(minWidth) {
  const subscribe = useCallback((onStoreChange) => {
    if (typeof window === 'undefined') return () => {}
    const mql = typeof window.matchMedia === 'function'
      ? window.matchMedia(`(min-width: ${minWidth / 16}rem)`)
      : null
    mql?.addEventListener('change', onStoreChange)
    window.addEventListener('resize', onStoreChange)
    return () => {
      mql?.removeEventListener('change', onStoreChange)
      window.removeEventListener('resize', onStoreChange)
    }
  }, [minWidth])

  return useSyncExternalStore(
    subscribe,
    () => getMinWidthSnapshot(minWidth),
    () => true,
  )
}
