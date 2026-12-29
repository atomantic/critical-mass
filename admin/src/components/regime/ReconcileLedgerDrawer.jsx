import React, { useEffect, useId, useRef, useState } from 'react'
import Button from '../ui/Button'
import IconButton from '../ui/IconButton'
import ManualTrades from '../manual-trades/ManualTrades'
import FillRecalculation from './FillRecalculation'
import { pairQuery as buildPairQuery } from '../../utils/api'
import { formatExchangeName } from '../exchangeStyles'

function createReconcileOperationLock(onInvalidatePreview) {
  let activeOwner = null
  let activeCount = 0
  let generation = 0

  return {
    acquire(owner) {
      if (activeOwner !== null && (activeOwner !== owner || owner === 'recalc')) {
        return null
      }
      activeOwner = owner
      activeCount += 1
      if (owner === 'manual') {
        generation += 1
        onInvalidatePreview?.(generation)
      }
      let released = false
      return () => {
        if (released) return
        released = true
        activeCount = Math.max(0, activeCount - 1)
        if (activeCount === 0) {
          activeOwner = null
        }
      }
    },
    getGeneration() {
      return generation
    },
    isLocked() {
      return activeCount > 0
    },
  }
}

function ReconcileLedgerDrawerBody({
  onClose,
  exchange,
  pair,
  asset,
  quoteCurrency,
  isDryRun = false,
  fetchStatus,
  fetchFills,
  addToast,
  onManualTradesChange,
  onManualTradeComplete,
}) {
  const titleId = useId()
  const dialogRef = useRef(null)
  const previouslyFocusedRef = useRef(null)
  const onCloseRef = useRef(onClose)
  const [manualBusy, setManualBusy] = useState(false)
  const [recalcBusy, setRecalcBusy] = useState(false)
  const [previewInvalidationKey, setPreviewInvalidationKey] = useState(0)
  const [operationLock] = useState(() => createReconcileOperationLock(() => {
    setPreviewInvalidationKey(v => v + 1)
  }))
  const busy = manualBusy || recalcBusy
  const dismissibleRef = useRef(!busy)

  useEffect(() => {
    dismissibleRef.current = !busy
  }, [busy])

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return undefined

    previouslyFocusedRef.current ??= document.activeElement
    dialog.showModal()
    dialog.querySelector('[data-dialog-initial-focus]:not(:disabled)')?.focus()
    if (document.activeElement === dialog || !dialog.contains(document.activeElement)) {
      dialog.querySelector('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')?.focus()
    }

    const canDismiss = () => dismissibleRef.current && !operationLock.isLocked()
    const handleCancel = (event) => {
      if (!canDismiss()) {
        event.preventDefault()
      }
    }
    const handleClose = () => {
      if (!canDismiss()) {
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
      if (previouslyFocusedRef.current?.isConnected !== false) {
        previouslyFocusedRef.current?.focus?.()
      }
    }
  }, [operationLock])

  const requestClose = () => {
    if (!dismissibleRef.current || operationLock.isLocked()) return
    dialogRef.current?.close()
  }

  const handleBackdropClick = (event) => {
    if (event.target === dialogRef.current && dismissibleRef.current && !operationLock.isLocked()) {
      dialogRef.current?.close()
    }
  }

  const pairQuery = buildPairQuery(pair)
  const exchangeLabel = formatExchangeName(typeof exchange === 'string' ? exchange.trim() : '') || 'Exchange'

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClick={handleBackdropClick}
      className="m-0 ml-auto h-dvh w-full sm:w-[540px] lg:w-[640px] max-w-none max-h-none border-0 sm:border-l sm:border-gray-700 rounded-none bg-gray-900 text-gray-100 overflow-hidden backdrop:bg-black/60 p-0"
    >
      <div className="h-full flex flex-col">
        {/* Drawer Header */}
        <div className="px-5 py-4 border-b border-gray-700 flex items-center justify-between gap-3 shrink-0 bg-gray-800/80">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-white">Reconcile Ledger</h2>
            <p className="text-xs text-gray-400 mt-0.5 truncate">
              {exchangeLabel}{pair ? ` / ${pair}` : ''}
            </p>
          </div>
          <IconButton
            label="Close reconcile ledger drawer"
            onClick={requestClose}
            disabled={busy}
            variant="quiet"
            size="icon"
            data-dialog-initial-focus
          >
            &times;
          </IconButton>
        </div>

        {/* Drawer Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-5 py-5 space-y-6">
          <section className="space-y-3" aria-label="Step 1: Manual Trades and Unaccounted Exchange Fills">
            <h3 className="text-sm font-semibold text-gray-200">1. Manual Trades &amp; Unaccounted Fills</h3>
            <ManualTrades
              exchange={exchange}
              pair={pair}
              embedded
              defaultExpanded
              disabled={recalcBusy}
              operationLock={operationLock}
              onBusyChange={setManualBusy}
              onDataChange={onManualTradesChange}
              onReconciled={onManualTradeComplete}
            />
          </section>

          {!isDryRun && (
            <section className="space-y-2 border-t border-gray-800 pt-5" aria-label="Step 2: Recalculate from Fills">
              <h3 className="text-sm font-semibold text-gray-200">2. Recalculate from Fills</h3>
              <FillRecalculation
                asset={asset}
                exchange={exchange}
                pairQuery={pairQuery}
                fetchStatus={fetchStatus}
                fetchFills={fetchFills}
                addToast={addToast}
                quoteCurrency={quoteCurrency}
                disabled={manualBusy}
                invalidationKey={previewInvalidationKey}
                operationLock={operationLock}
                onBusyChange={setRecalcBusy}
              />
            </section>
          )}
        </div>

        {/* Drawer Footer */}
        <div className="px-5 py-3.5 border-t border-gray-700 bg-gray-800/80 flex items-center justify-between gap-3 shrink-0">
          <span className="text-xs text-gray-400" role="status" aria-live="polite">
            {busy ? 'Request in progress…' : ''}
          </span>
          <Button
            variant="cancel"
            size="sm"
            onClick={requestClose}
            disabled={busy}
          >
            Close
          </Button>
        </div>
      </div>
    </dialog>
  )
}

function ReconcileLedgerDrawer({ open, ...props }) {
  if (!open) return null
  return <ReconcileLedgerDrawerBody {...props} />
}

export default React.memo(ReconcileLedgerDrawer)
