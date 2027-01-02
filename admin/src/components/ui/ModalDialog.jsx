import { useEffect, useId, useRef, useState } from 'react'
import Button from './Button'
import { registerOpenDialog, unregisterOpenDialog } from './dialogStackStore'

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
 *
 * `dirty` intercepts Escape and backdrop clicks when `dismissible` is true and
 * shows a discard confirmation (`Keep Editing` / `Discard Changes`) before
 * calling `onClose`.
 */
function ModalDialog({ onClose, ariaLabel, labelledBy, describedBy, dismissible = true, canDismiss, dirty = false, fullscreen = false, drawer = false, maxWidthClassName = 'max-w-md', className = '', header = null, footer = null, children }) {
  const dialogRef = useRef(null)
  const previouslyFocusedRef = useRef(null)
  const dismissibleRef = useRef(dismissible)
  const canDismissRef = useRef(canDismiss)
  const dirtyRef = useRef(dirty)
  const discardApprovedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const [hasMoreBelow, setHasMoreBelow] = useState(false)
  const scrollBodyRef = useRef(null)
  const discardId = useId()

  useEffect(() => {
    dismissibleRef.current = dismissible
  }, [dismissible])

  useEffect(() => {
    canDismissRef.current = canDismiss
  }, [canDismiss])

  useEffect(() => {
    dirtyRef.current = dirty
  }, [dirty])

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const isDismissible = () => dismissibleRef.current && (canDismissRef.current?.() ?? true)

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
    registerOpenDialog(dialog)

    const handleCancel = (event) => {
      // Escape fires 'cancel' before closing — block it while a pending
      // action guard is active, mirroring the disabled Cancel/Confirm buttons.
      if (!isDismissible()) {
        event.preventDefault()
        return
      }
      // A non-cancelable cancel (the third Escape in a row) closes the dialog
      // anyway; handleClose opens the prompt, so do not open it here too.
      if (dirtyRef.current && !discardApprovedRef.current && event.cancelable) {
        event.preventDefault()
        setConfirmingDiscard(true)
      }
    }
    const handleClose = () => {
      // Chrome only honors preventDefault() on 'cancel' once per user
      // interaction, so a second Escape closes the dialog anyway. While a
      // pending action guard is active, put it straight back instead of
      // letting the trigger become clickable again (double submit).
      if (!isDismissible()) {
        dialog.showModal()
        registerOpenDialog(dialog)
        return
      }
      if (dirtyRef.current && !discardApprovedRef.current) {
        dialog.showModal()
        registerOpenDialog(dialog)
        setConfirmingDiscard(true)
        return
      }
      unregisterOpenDialog(dialog)
      previouslyFocusedRef.current?.focus?.()
      onCloseRef.current?.()
    }

    dialog.addEventListener('cancel', handleCancel)
    dialog.addEventListener('close', handleClose)
    return () => {
      dialog.removeEventListener('cancel', handleCancel)
      dialog.removeEventListener('close', handleClose)
      unregisterOpenDialog(dialog)
      // Restore focus even if the parent unmounted us directly (e.g. its
      // "open" state flipped to null/false without going through the
      // dialog's own close()).
      if (previouslyFocusedRef.current?.isConnected !== false) {
        previouslyFocusedRef.current?.focus?.()
      }
    }
  }, [])

  const handleBackdropClick = (event) => {
    // The <dialog> box is sized to exactly match its single child (the
    // padded wrapper below), so a click whose target is the dialog itself —
    // rather than the wrapper or anything inside it — landed on the
    // ::backdrop area outside the visible card, i.e. a real backdrop click.
    if (event.target === dialogRef.current && isDismissible()) {
      if (dirtyRef.current) {
        setConfirmingDiscard(true)
      } else {
        dialogRef.current?.close()
      }
    }
  }

  const handleConfirmDiscard = () => {
    discardApprovedRef.current = true
    setConfirmingDiscard(false)
    previouslyFocusedRef.current?.focus?.()
    onCloseRef.current?.()
  }

  const showDiscardConfirm = confirmingDiscard && dirty && dismissible
  const discardTitleId = `${discardId}-discard-title`
  const discardDescId = `${discardId}-discard-description`

  const hasHeader = header !== null && header !== undefined && header !== false
  const hasFooter = footer !== null && footer !== undefined && footer !== false
  const useSlots = !fullscreen && !drawer && (hasHeader || hasFooter)

  useEffect(() => {
    if (!useSlots) {
      setHasMoreBelow(false)
      return undefined
    }
    const body = scrollBodyRef.current
    if (!body) return undefined

    const updateScrollCue = () => {
      const remaining = body.scrollHeight - body.clientHeight - body.scrollTop
      setHasMoreBelow(remaining > 1)
    }

    updateScrollCue()
    body.addEventListener('scroll', updateScrollCue, { passive: true })

    let observer = null
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updateScrollCue)
      observer.observe(body)
      for (const child of body.children) {
        observer.observe(child)
      }
    }

    return () => {
      body.removeEventListener('scroll', updateScrollCue)
      observer?.disconnect()
    }
  }, [useSlots])

  const dialogClassName = fullscreen
    ? `m-0 w-full h-dvh max-w-none max-h-none border-0 rounded-none bg-gray-900 text-gray-100 overflow-hidden backdrop:bg-black/60 ${className}`
    : drawer
      ? `m-0 ml-auto h-dvh w-full sm:w-[540px] lg:w-[640px] max-w-none max-h-none border-0 sm:border-l sm:border-gray-700 rounded-none bg-gray-900 text-gray-100 overflow-hidden backdrop:bg-black/60 p-0 ${className}`
      : useSlots
        ? `m-auto bg-gray-800 border border-gray-600 rounded-lg ${maxWidthClassName} w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] open:flex open:flex-col overflow-hidden p-0 backdrop:bg-black/60 ${className}`
        : `m-auto bg-gray-800 border border-gray-600 rounded-lg ${maxWidthClassName} w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto backdrop:bg-black/60 ${className}`

  const bodyClassName = fullscreen || drawer
    ? 'h-full flex flex-col'
    : useSlots
      ? 'relative flex flex-col flex-1 min-h-0 overflow-hidden'
      : 'p-6'

  return (
    <>
      <dialog
        ref={dialogRef}
        aria-label={ariaLabel}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        onClick={handleBackdropClick}
        className={dialogClassName}
      >
        <div className={bodyClassName}>
          {useSlots ? (
            <>
              {hasHeader && (
                <div className="shrink-0 px-6 pt-5 pb-4 border-b border-gray-700">
                  {header}
                </div>
              )}
              <div
                ref={scrollBodyRef}
                className={`flex-1 min-h-0 overflow-y-auto px-6 ${hasHeader ? 'pt-4' : 'pt-6'} ${hasFooter ? 'pb-4' : 'pb-6'}`}
              >
                {children}
              </div>
              {hasFooter ? (
                <div className="relative shrink-0 px-6 py-3.5 border-t border-gray-700 bg-gray-800">
                  {hasMoreBelow && (
                    <div
                      aria-hidden="true"
                      data-scroll-cue="bottom"
                      className="pointer-events-none absolute inset-x-0 bottom-full h-8 bg-linear-to-t from-gray-800 via-gray-800/80 to-transparent"
                    />
                  )}
                  {footer}
                </div>
              ) : hasMoreBelow && (
                <div
                  aria-hidden="true"
                  data-scroll-cue="bottom"
                  className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-gray-800 via-gray-800/80 to-transparent"
                />
              )}
            </>
          ) : children}
        </div>
      </dialog>
      {showDiscardConfirm && (
        <ModalDialog
          labelledBy={discardTitleId}
          describedBy={discardDescId}
          maxWidthClassName="max-w-sm"
          onClose={() => setConfirmingDiscard(false)}
        >
          <h3 id={discardTitleId} className="text-white text-lg font-medium mb-3">
            Discard Unsaved Changes?
          </h3>
          <p id={discardDescId} className="text-gray-300 text-sm mb-4">
            Your unsaved changes will be lost if you close this dialog.
          </p>
          <div className="flex justify-end gap-3">
            <Button variant="cancel" onClick={() => setConfirmingDiscard(false)} data-dialog-initial-focus>
              Keep Editing
            </Button>
            <Button variant="destructive" onClick={handleConfirmDiscard}>
              Discard Changes
            </Button>
          </div>
        </ModalDialog>
      )}
    </>
  )
}

export default ModalDialog
