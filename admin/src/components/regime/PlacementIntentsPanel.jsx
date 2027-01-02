import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import Button from '../ui/Button'
import Card from '../ui/Card'
import SafeLink from '../ui/SafeLink'
import { memo, useState } from 'react'
import { buildFundLogsHref, buildFundTransactionsHref, resolvePairFromQuery } from '../../utils/fundLinks.mjs'
import { formatTimestamp } from './regimeFormat'
import ConfirmDialog from '../ui/ConfirmDialog'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText, formatOperatorReason } from '../../utils/formatOperatorError.mjs'
import { LEGACY_DCA_CHANGED_EVENT } from '../../utils/legacyDca.mjs'

const canReconcile = intent => intent.id !== 'unreadable-intent-file' && intent.needsAttention !== false

function PlacementIntentsPanel({ placementIntents, asset, exchange, pair, pairQuery, addToast, fetchStatus, fetchFills, quoteCurrency }) {
  const { formatPrice } = quoteFormatters(quoteCurrency)
  const resolvedPair = pair || resolvePairFromQuery(pairQuery)
  // { intent, action: 'adopt'|'discard' } — operator reconcile of an unresolved placement intent
  const [intentConfirm, setIntentConfirm] = useState(null)
  const [intentError, setIntentError] = useState('')
  const { isBusy, runLocked } = useMutationLocks()
  const reconcilingIntent = isBusy('reconcile')
  const canConfirm = intentConfirm && placementIntents.some(intent =>
    intent.id === intentConfirm.intent.id && canReconcile(intent)
  )
  const openIntentConfirm = (intent, action) => {
    setIntentError('')
    setIntentConfirm({ intent, action })
  }
  const closeIntentConfirm = () => {
    if (reconcilingIntent) return
    setIntentError('')
    setIntentConfirm(null)
  }
  // Operator: reconcile an unresolved placement intent. Until one is resolved
  // the fund refuses every new placement (and keeps refusing across restarts),
  // because an order we never got an answer for may be resting live.
  const handleReconcileIntent = () => {
    if (!canConfirm) return
    const { intent, action } = intentConfirm
    return runLocked('reconcile', async () => {
      setIntentError('')
      try {
        const result = await apiPost(`/api/${exchange}/regime/reconcile-placement-intent${pairQuery}`, { intentId: intent.id, action })
        const data = result.data ?? {}
        if (result.ok && data.success) {
          addToast({
            type: 'success',
            title: action === 'adopt' ? 'Order adopted' : 'Unresolved order cleared',
            message: data.message || 'Placements resume for this fund',
          })
          setIntentError('')
          setIntentConfirm(null)
          fetchStatus()
          fetchFills()
          // A resolved Simple DCA placement leaves the app-wide Simple DCA banner's inventory.
          window.dispatchEvent(new Event(LEGACY_DCA_CHANGED_EVENT))
        } else {
          const message = describeMutationFailure(result, describeActionFailure(result.status, data), { exchange })
          setIntentError(message)
          addToast({
            type: 'error',
            title: 'Reconcile failed',
            message,
          })
          if (data.status) fetchStatus()
        }
      } catch (err) {
        const message = formatOperatorErrorText(err?.message || 'Network error', { exchange })
        setIntentError(message)
        addToast({
          type: 'error',
          title: 'Reconcile failed',
          message,
        })
      }
    })
  }
  return (
    <>
      {placementIntents.length > 0 && (
        <Card border="border-amber-600/60">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 className="text-sm font-medium text-amber-400">
              Unresolved Placements ({placementIntents.length})
            </h2>
            <span className="text-xs text-gray-400">New orders are blocked until these are reconciled</span>
          </div>
          <div className="space-y-2">
            {placementIntents.map(intent => {
              const logLookupId = typeof intent.clientOrderId === 'string' && intent.clientOrderId.trim()
                ? intent.clientOrderId.trim()
                : (typeof intent.orderId === 'string' && intent.orderId.trim() ? intent.orderId.trim() : '')
              const txLookupId = typeof intent.orderId === 'string' && intent.orderId.trim()
                ? intent.orderId.trim()
                : (typeof intent.tradeId === 'string' && intent.tradeId.trim() ? intent.tradeId.trim() : '')
              return (
                <div key={intent.id} className="rounded-sm bg-gray-900/60 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono text-gray-200">
                      <span className={intent.needsAttention ? 'text-amber-400' : 'text-gray-400'}>
                        {intent.status === 'unresolved' ? 'Needs check' : 'Sending order'}
                      </span>
                      {' · '}{intent.action || 'order'}{' · '}{intent.side || '?'}
                      {intent.size ? ` ${formatAsset(Number(intent.size))} ${asset}` : ''}
                      {intent.price ? ` @ ${formatPrice(intent.price)}` : ''}
                    </div>
                    {canReconcile(intent) && (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          onClick={() => openIntentConfirm(intent, 'adopt')}
                          disabled={reconcilingIntent || !intent.clientOrderId}
                          title={intent.clientOrderId ? 'Look the order up on the exchange and adopt it into tracking' : 'No client order id was recorded — check the exchange manually, then discard'}
                          variant="primary" size="xs"
                        >
                          Adopt
                        </Button>
                        <Button
                          type="button"
                          onClick={() => openIntentConfirm(intent, 'discard')}
                          disabled={reconcilingIntent}
                          variant="caution" size="xs"
                        >
                          Discard
                        </Button>
                      </div>
                    )}
                  </div>
                  <div className="mt-2 text-gray-400">
                    {intent.id !== 'unreadable-intent-file' && intent.needsAttention === false
                      ? 'Waiting for exchange response before manual reconciliation is available.'
                      : intent.recoveryHint}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-gray-400 font-mono">
                    <span>
                      {intent.clientOrderId ? `client order ${intent.clientOrderId} · ` : ''}
                      {formatTimestamp(intent.createdAt)}
                      {intent.reason ? ` · ${formatOperatorReason(intent.reason, { exchange })}` : ''}
                    </span>
                    {(logLookupId || txLookupId) && resolvedPair && exchange && (
                      <span className="inline-flex items-center gap-2 font-sans">
                        {logLookupId && (
                          <SafeLink
                            to={buildFundLogsHref(exchange, resolvedPair, { q: logLookupId })}
                            aria-label={`View engine logs for ${logLookupId}`}
                            className="text-blue-400 hover:text-blue-300 hover:underline whitespace-nowrap"
                          >
                            Engine Logs
                          </SafeLink>
                        )}
                        {txLookupId && (
                          <SafeLink
                            to={buildFundTransactionsHref(exchange, resolvedPair, { search: txLookupId })}
                            aria-label={`View transactions for ${txLookupId}`}
                            className="text-blue-400 hover:text-blue-300 hover:underline whitespace-nowrap"
                          >
                            Transactions
                          </SafeLink>
                        )}
                      </span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </Card>
      )}
      {canConfirm && (
        <ConfirmDialog
          id="reconcile-intent"
          title={intentConfirm.action === 'adopt' ? 'Adopt the exchange order' : 'Clear unresolved order'}
          description={intentConfirm.action === 'adopt'
            ? 'Looks this placement up on the exchange by its client order id and, only if a live or filled order comes back, brings it under normal tracking. Nothing is adopted on an empty or failed lookup.'
            : 'Clears the record so this fund can place orders again. Do this only once you have checked the exchange yourself and confirmed no order from this placement is live — a duplicate would trade against the same capital twice.'}
          confirmLabel={intentConfirm.action === 'adopt' ? 'Look up & adopt' : 'Clear unresolved order'}
          busyLabel="Working…"
          confirmVariant={intentConfirm.action === 'adopt' ? 'primary' : 'caution'}
          busy={reconcilingIntent}
          error={intentError}
          onClose={closeIntentConfirm}
          onConfirm={handleReconcileIntent}
        >
          <p className="text-gray-400 text-xs mb-4 font-mono break-all">
            {intentConfirm.intent?.action || 'order'} · {intentConfirm.intent?.side || '?'}
            {intentConfirm.intent?.clientOrderId ? ` · client order ${intentConfirm.intent.clientOrderId}` : ' · no client order id recorded'}
          </p>
        </ConfirmDialog>
      )}
    </>
  )
}

export default memo(PlacementIntentsPanel)
