import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { ToastContext } from '../useToast'
import Button from './Button'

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

const TOAST_TYPE_LABELS = {
  error: 'Error',
  warning: 'Warning',
  success: 'Success',
  info: 'Info',
  trade: 'Trade',
}

function isAssertiveToast(type) {
  return type === 'error' || type === 'warning'
}

function formatToastAnnouncement(type, title, message) {
  const body = [title, message].filter((part) => part != null && part !== '').join(': ')
  if (!body) return ''
  const label = TOAST_TYPE_LABELS[type] ?? TOAST_TYPE_LABELS.info
  return `${label}: ${body}`
}

function Toast({ id, type, title, message, sticky, autoDismiss, onClose }) {
  const timerRef = useRef(null)
  const [paused, setPaused] = useState(false)
  const persistent = !autoDismiss || type === 'error' || Boolean(sticky)

  // Toasts stay until dismissed by default; when opt-in auto-dismiss is enabled,
  // non-error, non-sticky toasts close after 5s and pause on hover/focus.
  useEffect(() => {
    if (persistent || paused) return undefined
    timerRef.current = setTimeout(() => onClose(id), 5000)
    return () => clearTimeout(timerRef.current)
  }, [id, onClose, persistent, paused])

  const handleDismiss = () => {
    clearTimeout(timerRef.current)
    onClose(id)
  }

  return (
    <div
      data-toast-card=""
      data-toast-type={type}
      className={`flex items-start gap-3 p-4 rounded-lg border shadow-lg animate-slide-in ${toastStyles[type] ?? toastStyles.info}`}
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
        type="button"
        onClick={handleDismiss}
        aria-label="Dismiss notification"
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
  const [autoDismiss, setAutoDismiss] = useState(false)
  const [politeAnnouncement, setPoliteAnnouncement] = useState({ id: null, text: '', revision: 0 })
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState({ id: null, text: '', revision: 0 })

  const addToast = useCallback(({ type = 'info', title, message, sticky = false }) => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev.slice(-4), { id, type, title, message, sticky }])
    const text = formatToastAnnouncement(type, title, message)
    if (text) {
      if (isAssertiveToast(type)) {
        setAssertiveAnnouncement((cur) => ({ id, text, revision: cur.revision + 1 }))
      } else {
        setPoliteAnnouncement((cur) => ({ id, text, revision: cur.revision + 1 }))
      }
    }
    return id
  }, [])

  const removeToast = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
    setPoliteAnnouncement((cur) => (cur.id === id ? { id: null, text: '', revision: cur.revision } : cur))
    setAssertiveAnnouncement((cur) => (cur.id === id ? { id: null, text: '', revision: cur.revision } : cur))
  }, [])

  const clearToasts = useCallback(() => {
    setToasts([])
    setPoliteAnnouncement((cur) => ({ id: null, text: '', revision: cur.revision }))
    setAssertiveAnnouncement((cur) => ({ id: null, text: '', revision: cur.revision }))
  }, [])

  const value = useMemo(() => ({ addToast, removeToast, clearToasts }), [addToast, removeToast, clearToasts])

  return (
    <ToastContext value={value}>
      {children}
      <div
        data-testid="toast-live-polite"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        <span key={politeAnnouncement.revision}>{politeAnnouncement.text}</span>
      </div>
      <div
        data-testid="toast-live-assertive"
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
      >
        <span key={assertiveAnnouncement.revision}>{assertiveAnnouncement.text}</span>
      </div>
      <div
        data-testid="toast-stack"
        className="fixed right-4 z-50 flex flex-col gap-2 max-w-sm max-h-[60vh] overflow-y-auto"
        style={{ bottom: 'calc(1rem + var(--alert-banner-height, 0px))' }}
      >
        {toasts.length > 0 && (
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-gray-900/95 border border-gray-700 shadow-lg">
            <Button
              variant={autoDismiss ? 'soft-info' : 'secondary'}
              size="xs"
              aria-pressed={autoDismiss}
              onClick={() => setAutoDismiss((prev) => !prev)}
            >
              Auto-dismiss {autoDismiss ? 'on' : 'off'}
            </Button>
            <Button
              variant="quiet"
              size="xs"
              onClick={clearToasts}
            >
              Dismiss all
            </Button>
          </div>
        )}
        {toasts.map((toast) => (
          <Toast key={toast.id} {...toast} autoDismiss={autoDismiss} onClose={removeToast} />
        ))}
      </div>
    </ToastContext>
  )
}

export default ToastProvider
