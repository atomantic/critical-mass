import { createElement, lazy } from 'react'

const DEFAULT_RETRY_DELAY_MS = 250
const DEFAULT_RETRIES = 1
const PRELOAD_RELOAD_STORAGE_KEY = 'cm:chunk-reload-ts'
const PRELOAD_RELOAD_WINDOW_MS = 60_000

const CHUNK_LOAD_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /failed to load module script/i,
  /loading (?:css )?chunk\b[\s\S]*\bfailed/i,
  /unable to preload css/i,
  /\bchunkloaderror\b/i,
]

// Tracks errors originating from a failed dynamic import in lazyRetry without
// mutating potentially frozen Error instances.
const lazyImportErrors = new WeakSet()

// Registry of all lazyRetry entries so error boundaries can reset failed
// React.lazy singletons without re-suspending already-loaded healthy chunks.
const registeredLazyEntries = new Set()

// When vite:preloadError is prevented (e.g. after the reload guard already ran),
// Vite's preload helper resolves the dynamic import promise to `undefined`
// instead of rejecting. Retain the latest preload payload so lazyRetry can
// still retry and surface the real chunk-load error to the boundary.
let lastPreloadError = null

function markLazyImportError(error) {
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    lazyImportErrors.add(error)
  }
  return error
}

function delay(ms) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Classifies dynamic-import and Vite/browser chunk-load failures while avoiding
 * false positives on ordinary runtime render errors.
 */
export function isChunkLoadError(error) {
  if (!error) return false
  if ((typeof error === 'object' || typeof error === 'function') && lazyImportErrors.has(error)) {
    return true
  }
  if (typeof error === 'object' && error.name === 'ChunkLoadError') {
    return true
  }
  const message = error instanceof Error
    ? `${error.name || ''} ${error.message || ''}`
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && typeof error.message === 'string'
        ? error.message
        : ''
  if (!message) return false
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(message))
}

/**
 * Wraps a dynamic `import()` factory in a resettable `React.lazy` component.
 * Failed imports automatically retry once after a short backoff before
 * surfacing the rejection to the nearest error boundary.
 */
export function lazyRetry(load, options = {}) {
  const retries = Number.isInteger(options.retries) && options.retries >= 0
    ? options.retries
    : DEFAULT_RETRIES
  const retryDelayMs = typeof options.retryDelayMs === 'number' && options.retryDelayMs >= 0
    ? options.retryDelayMs
    : DEFAULT_RETRY_DELAY_MS

  const entry = {
    failed: false,
    Component: null,
    reset() {
      entry.failed = false
      entry.Component = lazy(loadWithRetry)
    },
  }

  async function loadWithRetry() {
    let lastError
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const mod = await load()
        if (!mod || typeof mod !== 'object' || !('default' in mod)) {
          const preloadErr = lastPreloadError
          lastPreloadError = null
          throw preloadErr instanceof Error
            ? preloadErr
            : new Error(typeof preloadErr === 'string' && preloadErr ? preloadErr : 'Failed to fetch dynamically imported module')
        }
        entry.failed = false
        return mod
      } catch (err) {
        lastError = err
        if (attempt < retries) {
          await delay(retryDelayMs)
        }
      }
    }
    entry.failed = true
    throw markLazyImportError(lastError)
  }

  entry.reset()
  registeredLazyEntries.add(entry)

  function RetryableLazyComponent(props) {
    return createElement(entry.Component, props)
  }

  RetryableLazyComponent.reset = entry.reset
  RetryableLazyComponent.preload = load
  return RetryableLazyComponent
}

/**
 * Recreates cached `React.lazy` wrappers for any lazy chunks whose previous
 * import failed, so clicking Try again / Retry panel triggers a fresh import.
 */
export function resetFailedLazyChunks() {
  for (const entry of registeredLazyEntries) {
    if (entry.failed) {
      entry.reset()
    }
  }
}

export const pageNavigation = {
  reload() {
    window.location.reload()
  },
}

export function reloadPage() {
  pageNavigation.reload()
}

function resolveSessionStorage() {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null
  } catch {
    return null
  }
}

/**
 * Registers a `vite:preloadError` listener that suppresses unhandled preload
 * errors and triggers at most one guarded page reload per session window.
 * Returns a cleanup function that removes the listener.
 */
export function installPreloadErrorRecovery({
  target = typeof window !== 'undefined' ? window : null,
  storage,
  reload = reloadPage,
  now = () => Date.now(),
  storageKey = PRELOAD_RELOAD_STORAGE_KEY,
  windowMs = PRELOAD_RELOAD_WINDOW_MS,
} = {}) {
  if (!target || typeof target.addEventListener !== 'function') {
    return () => {}
  }

  const resolvedStorage = storage === undefined ? resolveSessionStorage() : storage

  const handlePreloadError = (event) => {
    event?.preventDefault?.()
    if (event && 'payload' in event && event.payload) {
      lastPreloadError = event.payload
    }
    if (!resolvedStorage) return
    try {
      const currentTime = now()
      const lastAttemptRaw = resolvedStorage.getItem(storageKey)
      const lastAttempt = lastAttemptRaw ? Number(lastAttemptRaw) : Number.NaN
      if (Number.isFinite(lastAttempt) && currentTime - lastAttempt >= 0 && currentTime - lastAttempt < windowMs) {
        return
      }
      resolvedStorage.setItem(storageKey, String(currentTime))
      reload()
    } catch {
      // If sessionStorage is unavailable or throws, avoid reloading so we
      // cannot enter an infinite reload loop; the error boundary offers a
      // manual Reload page button.
    }
  }

  target.addEventListener('vite:preloadError', handlePreloadError)
  return () => {
    target.removeEventListener('vite:preloadError', handlePreloadError)
  }
}
