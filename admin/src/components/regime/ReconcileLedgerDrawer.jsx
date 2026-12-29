import React, { useCallback, useEffect, useId, useState } from 'react'
import Button from '../ui/Button'
import IconButton from '../ui/IconButton'
import ModalDialog from '../ui/ModalDialog'
import StatusAlert from '../ui/StatusAlert'
import ManualTrades from '../manual-trades/ManualTrades'
import FillRecalculation from './FillRecalculation'
import { pairQuery as buildPairQuery } from '../../utils/api'
import { formatExchangeName } from '../exchangeStyles'

function FeedbackIcon({ tone }) {
  if (tone === 'success') {
    return (
      <svg aria-hidden="true" className="w-4 h-4 text-green-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
        <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (tone === 'warning') {
    return (
      <svg aria-hidden="true" className="w-4 h-4 text-yellow-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
        <path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (tone === 'error') {
    return (
      <svg aria-hidden="true" className="w-4 h-4 text-red-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
        <path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg aria-hidden="true" className="w-4 h-4 text-blue-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
      <path d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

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
  engineUnavailable = false,
  fetchStatus,
  fetchFills,
  addToast,
  onManualTradesChange,
  onManualTradeComplete,
}) {
  const titleId = useId()
  const [manualBusy, setManualBusy] = useState(false)
  const [recalcBusy, setRecalcBusy] = useState(false)
  const [previewInvalidationKey, setPreviewInvalidationKey] = useState(0)
  // Inline feedback banner shown inside ModalDialog because global ToastProvider
  // renders behind the native <dialog> top-layer backdrop.
  const [feedback, setFeedback] = useState(null)
  const [operationLock] = useState(() => createReconcileOperationLock(() => {
    setPreviewInvalidationKey(v => v + 1)
  }))
  const busy = manualBusy || recalcBusy

  useEffect(() => {
    setFeedback(null)
  }, [exchange, pair])

  const handleManualFeedback = useCallback((next) => {
    if (!next) {
      setFeedback(prev => (prev?.section === 'manual' ? null : prev))
      return
    }
    setFeedback({ ...next, section: 'manual' })
  }, [])

  const handleRecalcFeedback = useCallback((next) => {
    if (!next) {
      setFeedback(prev => (prev?.section === 'recalc' ? null : prev))
      return
    }
    setFeedback({ ...next, section: 'recalc' })
  }, [])

  const requestClose = () => {
    if (busy || operationLock.isLocked()) return
    onClose?.()
  }

  const pairQuery = buildPairQuery(pair)
  const exchangeLabel = formatExchangeName(typeof exchange === 'string' ? exchange.trim() : '') || 'Exchange'
  const dismissLabel = feedback?.tone === 'error'
    ? 'Dismiss error'
    : feedback?.tone === 'warning'
      ? 'Dismiss warning'
      : 'Dismiss notification'

  return (
    <ModalDialog
      drawer
      labelledBy={titleId}
      dismissible={!busy}
      canDismiss={() => !operationLock.isLocked()}
      onClose={onClose}
    >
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

      {/* Offline / Connection Lost Notice */}
      {engineUnavailable && (
        <StatusAlert
          tone="warning"
          size="compact"
          data-testid="reconcile-drawer-offline-notice"
          className="rounded-none border-x-0 border-t-0 px-5 py-2.5 text-xs shrink-0"
        >
          {busy
            ? 'Engine connection lost while an operation is in progress. New actions stay disabled until it finishes and connection recovers.'
            : 'Engine connection lost. New ledger actions are disabled until connection recovers.'}
        </StatusAlert>
      )}

      {/* Pinned Inline Feedback Banner */}
      {feedback && (
        <StatusAlert
          tone={feedback.tone}
          size="compact"
          data-testid="reconcile-drawer-feedback"
          className="rounded-none border-x-0 border-t-0 px-5 py-2.5 text-xs shrink-0"
          action={(
            <IconButton
              label={dismissLabel}
              onClick={() => setFeedback(null)}
              variant={feedback.tone === 'error' ? 'quiet-danger' : 'quiet'}
              size="icon"
              className="shrink-0"
            >
              &times;
            </IconButton>
          )}
        >
          <span className="flex items-center gap-2 min-w-0">
            <FeedbackIcon tone={feedback.tone} />
            <span className="break-words">
              {feedback.title ? <strong className="font-semibold">{feedback.title}: </strong> : null}
              {feedback.message}
            </span>
          </span>
        </StatusAlert>
      )}

      {/* Drawer Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-5 py-5 space-y-6">
        <section className="space-y-3" aria-label="Step 1: Manual Trades and Unaccounted Exchange Fills">
          <h3 className="text-sm font-semibold text-gray-200">1. Manual Trades &amp; Unaccounted Fills</h3>
          <ManualTrades
            exchange={exchange}
            pair={pair}
            embedded
            defaultExpanded
            disabled={recalcBusy || engineUnavailable}
            operationLock={operationLock}
            onBusyChange={setManualBusy}
            onDataChange={onManualTradesChange}
            onReconciled={onManualTradeComplete}
            onFeedback={handleManualFeedback}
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
              disabled={manualBusy || engineUnavailable}
              invalidationKey={previewInvalidationKey}
              operationLock={operationLock}
              onBusyChange={setRecalcBusy}
              onFeedback={handleRecalcFeedback}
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
    </ModalDialog>
  )
}

function ReconcileLedgerDrawer({ open, ...props }) {
  if (!open) return null
  return <ReconcileLedgerDrawerBody {...props} />
}

export default React.memo(ReconcileLedgerDrawer)
