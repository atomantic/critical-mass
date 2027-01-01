import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { computeTooltipPosition, GAP, MARGIN } from '../tooltipPosition.mjs'
import { getTopDialog } from './dialogStackStore'

const WIDTHS = { 'w-52': 208, 'w-72': 288, 'w-80': 320 }
export const HOVER_CLOSE_DELAY_MS = 180

// Closed content is not mounted, so it never affects layout.
export default function InfoTooltip({ tip, label = 'More information', align = 'center', width = 'w-52', iconClassName = 'w-3 h-3', className = 'ml-1' }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState(null)
  const triggerRef = useRef(null)
  const popupRef = useRef(null)
  const closeTimerRef = useRef(null)
  const id = useId()
  const descriptionId = `${id}-description`
  const maxWidth = WIDTHS[width] || WIDTHS['w-52']

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  const reposition = useCallback(() => {
    if (!triggerRef.current || !popupRef.current) return
    setPos(computeTooltipPosition({
      trigger: triggerRef.current.getBoundingClientRect(),
      popup: { height: popupRef.current.scrollHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      align,
      maxWidth,
    }))
  }, [align, maxWidth])

  useLayoutEffect(() => {
    if (open) reposition()
    else setPos(null)
  }, [open, reposition])

  useEffect(() => {
    if (!open) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape') {
        const enclosingDialog = triggerRef.current?.closest?.('dialog') ?? null
        const isActiveLayer = enclosingDialog === getTopDialog()
        if (isActiveLayer) {
          e.preventDefault()
          e.stopPropagation()
        }
        clearCloseTimer()
        setOpen(false)
        if (isActiveLayer && popupRef.current?.contains(document.activeElement)) {
          triggerRef.current?.focus()
        }
      }
    }
    const onPointerDown = (e) => {
      if (triggerRef.current?.contains(e.target) || popupRef.current?.contains(e.target)) return
      clearCloseTimer()
      setOpen(false)
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [open, reposition, clearCloseTimer])

  const hoverOpen = (e) => {
    if (e.pointerType !== 'mouse') return
    clearCloseTimer()
    setOpen(true)
  }

  const hoverClose = (e) => {
    if (e.pointerType !== 'mouse' || document.activeElement === triggerRef.current) return
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      if (document.activeElement !== triggerRef.current) {
        setOpen(false)
      }
    }, HOVER_CLOSE_DELAY_MS)
  }

  const fallbackWidth = Math.min(maxWidth, (typeof window === 'undefined' ? maxWidth : window.innerWidth) - MARGIN * 2)

  return (
    <span className={`relative inline-flex align-middle ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={descriptionId}
        aria-controls={open ? id : undefined}
        onClick={() => {
          clearCloseTimer()
          setOpen(o => !o)
        }}
        onPointerEnter={hoverOpen}
        onPointerLeave={hoverClose}
        className="relative inline-flex min-h-6 min-w-6 items-center justify-center cursor-help text-gray-400 hover:text-gray-200 focus-visible:text-gray-200 focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-gray-400 rounded-full transition-colors pointer-coarse:after:absolute pointer-coarse:after:-inset-4 pointer-coarse:after:content-['']"
      >
        <svg className={iconClassName} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 16v-4M12 8h.01" />
        </svg>
      </button>
      <span id={descriptionId} className="sr-only" hidden>{tip}</span>
      {open && createPortal(
        <div
          onClick={(e) => e.stopPropagation()}
          onPointerEnter={hoverOpen}
          onPointerLeave={hoverClose}
          style={pos
            ? { left: pos.left, top: pos.top, width: pos.width }
            : { left: MARGIN, top: MARGIN, width: fallbackWidth, visibility: 'hidden' }}
          className="fixed z-50"
        >
          {pos && (
            <div
              aria-hidden="true"
              data-tooltip-bridge=""
              style={pos.placement === 'below'
                ? { position: 'absolute', left: 0, right: 0, bottom: '100%', height: GAP }
                : { position: 'absolute', left: 0, right: 0, top: '100%', height: GAP }}
            />
          )}
          <div
            ref={popupRef}
            id={id}
            role="tooltip"
            style={pos ? { maxHeight: pos.maxHeight } : undefined}
            className="overflow-y-auto overscroll-contain wrap-break-word px-3 py-2 bg-gray-900 border border-gray-700 text-xs text-gray-300 rounded-lg shadow-lg space-y-0.5 leading-snug text-left normal-case font-normal"
          >
            {tip}
          </div>
        </div>,
        triggerRef.current?.closest?.('dialog') ?? document.body
      )}
    </span>
  )
}
