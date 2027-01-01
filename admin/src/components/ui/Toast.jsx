import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { ToastContext } from '../useToast'
import { useTopDialog } from './dialogStackStore'

// Toast types with their styles
const toastStyles = {
  success: 'bg-green-900/90 border-green-600 text-green-100',
  error: 'bg-red-900/90 border-red-600 text-red-100',
  warning: 'bg-yellow-900/90 border-yellow-600 text-yellow-100',
  info: 'bg-blue-900/90 border-blue-600 text-blue-100',
  trade: 'bg-purple-900/90 border-purple-600 text-purple-100',
}

// Icons for each type
const toastIcons = {
  success: (
    <svg className="w-5 h-5 text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M5 13l4 4L19 7" />
    </svg>
  ),
  error: (
    <svg className="w-5 h-5 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
    </svg>
  ),
  warning: (
    <svg className="w-5 h-5 text-yellow-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
    </svg>
  ),
  info: (
    <svg className="w-5 h-5 text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  ),
  trade: (
    <svg className="w-5 h-5 text-purple-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
    </svg>
  ),
}

function Toast({ id, type, title, message, sticky, onClose, returnFocusRef }) {
  const timerRef = useRef(null)
  const [paused, setPaused] = useState(false)
  const persistent = sticky !== undefined ? Boolean(sticky) : type === 'error'

  // Errors (unless explicitly marked sticky: false) and sticky toasts stay until dismissed;
  // other toasts auto-close after 5s and pause on hover/focus.
  useEffect(() => {
    if (persistent || paused) return undefined
    timerRef.current = setTimeout(() => onClose(id), 5000)
    return () => clearTimeout(timerRef.current)
  }, [id, onClose, persistent, paused])

  const handleDismiss = (event) => {
    clearTimeout(timerRef.current)
    // detail === 0 means the click came from the keyboard. Only then move focus,
    // so the button being removed does not leave focus on BODY.
    if (event?.detail === 0) {
      const buttons = [...(event.currentTarget.closest('[data-testid="toast-stack"]')?.querySelectorAll('[data-toast-dismiss]') ?? [])]
      const index = buttons.indexOf(event.currentTarget)
      const next = buttons[index + 1] ?? buttons[index - 1]
      // Take the first candidate that actually accepts focus; a control that
      // cannot take focus would otherwise leave it on BODY. When portaled
      // inside a modal <dialog>, fall back to a focusable control inside the
      // dialog before #main-content (which is inert behind the modal).
      const dialog = event.currentTarget.closest('dialog')
      const dialogFallback = dialog
        ? [...dialog.querySelectorAll('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')]
            .find((el) => !el.closest('[data-testid="toast-stack"]'))
        : null
      const candidates = [next, returnFocusRef?.current, dialogFallback, document.getElementById('main-content')]
      for (const candidate of candidates) {
        if (!candidate?.isConnected) continue
        candidate.focus()
        if (document.activeElement === candidate) break
      }
    }
    onClose(id)
  }

  return (
    <div
      className={`flex items-start gap-3 p-4 rounded-lg border shadow-lg animate-slide-in ${toastStyles[type]}`}
      role="alert"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <div className="shrink-0 mt-0.5">{toastIcons[type]}</div>
      <div className="flex-1 min-w-0">
        {title && <div className="font-semibold text-sm">{title}</div>}
        <div className="text-sm opacity-90">{message}</div>
      </div>
      <button
        onClick={handleDismiss}
        aria-label="Dismiss notification"
        data-toast-dismiss
        className="shrink-0 -m-2 p-2 min-h-11 min-w-11 flex items-center justify-center opacity-70 hover:opacity-100 transition-opacity"
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>
  )
}

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])
  // Where focus was before it entered the toast stack, for keyboard dismissal.
  const returnFocusRef = useRef(null)
  const inlineSlotRef = useRef(null)
  const topDialog = useTopDialog()
  // Persistent portal host reparented between the topmost open <dialog> and
  // normal document flow so active Toast instances keep their state and timers.
  const [portalHost] = useState(() => {
    if (typeof document === 'undefined') return null
    const host = document.createElement('div')
    host.style.display = 'contents'
    return host
  })

  useLayoutEffect(() => {
    if (!portalHost) return undefined
    const target = topDialog?.isConnected ? topDialog : inlineSlotRef.current
    if (target && portalHost.parentNode !== target) {
      target.appendChild(portalHost)
    }
    return undefined
  }, [portalHost, topDialog])

  useLayoutEffect(() => () => {
    portalHost?.remove()
  }, [portalHost])

  const rememberFocusSource = (event) => {
    const from = event.relatedTarget
    if (from instanceof Element && event.currentTarget.contains(from)) return
    // No source (focus came from nowhere) forgets the one from an earlier visit.
    returnFocusRef.current = from
  }

  const addToast = useCallback(({ type = 'info', title, message, sticky }) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-4), { id, type, title, message, sticky }])
    return id
  }, [])

  const removeToast = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const value = useMemo(() => ({ addToast, removeToast }), [addToast, removeToast])

  const toastStack = (
    <div
      data-testid="toast-stack"
      onFocus={rememberFocusSource}
      onClick={(event) => event.stopPropagation()}
      className="fixed left-4 right-4 sm:left-auto z-50 flex flex-col gap-2 max-w-sm max-h-[60vh] overflow-y-auto overflow-x-hidden"
      style={{ bottom: 'calc(1rem + var(--alert-banner-height, 0px))' }}
    >
      {toasts.map((toast) => (
        <Toast key={toast.id} {...toast} onClose={removeToast} returnFocusRef={returnFocusRef} />
      ))}
    </div>
  )

  return (
    <ToastContext value={value}>
      {children}
      <div ref={inlineSlotRef} className="contents" />
      {portalHost ? createPortal(toastStack, portalHost) : toastStack}
    </ToastContext>
  )
}

export default ToastProvider
