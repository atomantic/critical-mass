import { createContext, useContext, useCallback } from 'react'

// addToast returns the new toast's id so a caller can removeToast(id) once the
// message is stale (e.g. a sticky "restart to apply" warning after the restart).
export const ToastContext = createContext({
  addToast: () => null,
  removeToast: () => {},
})

export const useToast = () => useContext(ToastContext)

/*
 * Feedback convention for admin views (issue #1606). Pick the channel by what
 * the message is, not by what the component happened to do before:
 *
 *   - Toast (useToast / useNotify): the RESULT of an action the operator just
 *     took -- save/delete/create/test succeeded, or failed transiently. Toasts
 *     render in a fixed corner, so they are visible even when the button sat at
 *     the bottom of a long form. Errors stay until dismissed; others auto-close.
 *   - Inline, next to the field/form: validation errors and persistent states
 *     the operator must fix or keep seeing (bad input, load failures that
 *     replace the page body, "not configured", per-row status).
 *   - Banner (AlertBanner / page-level): engine-wide conditions that are not the
 *     result of one click (engine stopped, exchange unreachable, drawdown halt).
 *
 * ToastProvider portals the toast stack into the topmost open native <dialog>,
 * so live alerts and action errors remain visible and interactive during modal
 * workflows, while field-level validation errors stay inline next to the input.
 */

// notify(type, message, { title, sticky }) is sugar over addToast for the common
// "report the outcome of this request" call. type: success | error | warning |
// info. Errors never auto-close; pass `sticky` to keep a warning the operator must
// act on (e.g. "restart the engine to apply") until dismissed. Returns the toast
// id (null when there was no message) -- pair a sticky toast with
// useToast().removeToast(id) so it is dismissed once the condition clears.
export function useNotify() {
  const { addToast } = useToast()
  return useCallback((type, message, { title, sticky } = {}) => (
    message ? addToast({ type, title, message, sticky }) : null
  ), [addToast])
}

// Per-ToastProvider map of active action-scoped toast IDs so retrying or
// completing an operation supersedes only that operation's previous toast
// (including across drawer close/reopen) without clearing unrelated failures.
const scopedToastIdsByRemover = new WeakMap()

function getScopedToastMap(removeToast) {
  let map = scopedToastIdsByRemover.get(removeToast)
  if (!map) {
    map = new Map()
    scopedToastIdsByRemover.set(removeToast, map)
  }
  return map
}

export function useScopedToast(overrideAddToast) {
  const { addToast: contextAddToast, removeToast } = useToast()
  const addToast = overrideAddToast ?? contextAddToast

  const clear = useCallback((...scopes) => {
    const map = getScopedToastMap(removeToast)
    const ids = new Set()
    for (const scope of scopes) {
      if (!scope) continue
      const id = map.get(scope)
      if (id != null) {
        ids.add(id)
        map.delete(scope)
      }
    }
    for (const id of ids) {
      removeToast(id)
    }
  }, [removeToast])

  const emit = useCallback((scopes, payload) => {
    const scopeList = Array.isArray(scopes) ? scopes : [scopes]
    clear(...scopeList)
    const id = payload?.message ? addToast?.(payload) : null
    if (id != null) {
      const map = getScopedToastMap(removeToast)
      for (const scope of scopeList) {
        if (scope) map.set(scope, id)
      }
    }
    return id ?? null
  }, [addToast, clear, removeToast])

  return { clear, emit }
}
