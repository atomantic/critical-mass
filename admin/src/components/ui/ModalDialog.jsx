import { useEffect, useRef } from 'react'

/**
 * ModalDialog — shared native <dialog> wrapper for fund-operation confirmations.
 *
 * Wraps the ad-hoc `<div class="fixed inset-0 ...">` overlays used for fund
 * close/reopen and regime body actions (collapse, reset cycle, resume from
 * drawdown, roll-up, TP edit, DCA conversion) in a single native `<dialog>`
 * element so the browser provides real modal semantics for free: an
 * accessible dialog role, focus containment within the dialog, and
 * background-inert behavior — instead of hand-rolled focus-trap code.
 *
 * This component is designed to be mounted only while the dialog should be
 * open (`{someFlag && <ModalDialog>...}`), matching the existing call-site
 * pattern. It calls `showModal()` on mount and lets the browser own focus
 * containment. Mark the control that should receive initial focus with
 * `data-dialog-initial-focus` (usually Cancel or the active editor input).
 *
 * `dismissible` gates both Escape and backdrop-click dismissal so pending
 * in-flight actions (e.g. `disabled={closing}` on the existing buttons) can
 * keep the dialog open the same way they already disable Cancel/Confirm.
 */
function ModalDialog({ onClose, ariaLabel, labelledBy, describedBy, dismissible = true, fullscreen = false, maxWidthClassName = 'max-w-md', className = '', children }) {
  const dialogRef = useRef(null)
  const previouslyFocusedRef = useRef(null)
  const dismissibleRef = useRef(dismissible)
  const onCloseRef = useRef(onClose)

  useEffect(() => {
    dismissibleRef.current = dismissible
  }, [dismissible])

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  // Mount-once: this component only exists in the tree while the dialog
  // should be open, so opening/closing is driven by mount/unmount rather
  // than a separate `open` prop.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined

    // Strict Mode replays this effect while the native dialog still owns focus.
    previouslyFocusedRef.current ??= document.activeElement
    dialog.showModal()
    // React's autoFocus runs on mount, when the dialog is still closed.
    dialog.querySelector('[data-dialog-initial-focus]:not(:disabled)')?.focus()
    // If opening left focus on the dialog or outside it, use the first
    // enabled focusable descendant.
    if (document.activeElement === dialog || !dialog.contains(document.activeElement)) {
      dialog.querySelector('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')?.focus()
    }

    const handleCancel = (event) => {
      // Escape fires 'cancel' before closing — block it while a pending
      // action guard is active, mirroring the disabled Cancel/Confirm buttons.
      if (!dismissibleRef.current) event.preventDefault()
    }
    const handleClose = () => {
      // Chrome only honors preventDefault() on 'cancel' once per user
      // interaction, so a second Escape closes the dialog anyway. While a
      // pending action guard is active, put it straight back instead of
      // letting the trigger become clickable again (double submit).
      if (!dismissibleRef.current) {
        dialog.showModal()
        return
      }
      previouslyFocusedRef.current?.focus?.()
      onCloseRef.current?.()
    }

    dialog.addEventListener('cancel', handleCancel)
    dialog.addEventListener('close', handleClose)
    return () => {
      dialog.removeEventListener('cancel', handleCancel)
      dialog.removeEventListener('close', handleClose)
      // Restore focus even if the parent unmounted us directly (e.g. its
      // "open" state flipped to null/false without going through the
      // dialog's own close()).
      previouslyFocusedRef.current?.focus?.()
    }
  }, [])

  const handleBackdropClick = (event) => {
    // The <dialog> box is sized to exactly match its single child (the
    // padded wrapper below), so a click whose target is the dialog itself —
    // rather than the wrapper or anything inside it — landed on the
    // ::backdrop area outside the visible card, i.e. a real backdrop click.
    if (event.target === dialogRef.current && dismissibleRef.current) {
      dialogRef.current?.close()
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      onClick={handleBackdropClick}
      className={fullscreen
        ? `m-0 w-full h-dvh max-w-none max-h-none border-0 rounded-none bg-gray-900 text-gray-100 overflow-hidden backdrop:bg-black/60 ${className}`
        : `bg-gray-800 border border-gray-600 rounded-lg ${maxWidthClassName} w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto backdrop:bg-black/60 ${className}`}
    >
      <div className={fullscreen ? 'h-full flex flex-col' : 'p-6'}>{children}</div>
    </dialog>
  )
}

export default ModalDialog
