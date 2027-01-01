import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiGet } from '../utils/apiClient'
import { pairQuery as buildPairQuery } from '../utils/api'
import { getBaseCurrency, getQuoteCurrency } from '../utils/productId.mjs'
import { useOwnedResource } from './useOwnedResource'
import { needsAttention } from '../components/manual-trades/tradeRules'

/**
 * Shared fund-level ledger health state mounted in App.jsx for active fund
 * routes. Owns manual-trades polling, unified ledger attention derivation,
 * single ReconcileLedgerDrawer open state, and post-reconcile refresh fanout.
 */
export default function useFundLedgerHealth({
  enabled,
  exchange,
  pair,
  productId,
  isDryRun,
  unreachable,
  hasStatus,
  positionCoverage,
  fillDrift,
  fetchRegimeStatus,
  autoOpenReconcile = false,
  onAutoOpenReconcileConsumed,
}) {
  const fundKey = exchange && pair ? `${exchange}::${pair}` : null
  // The engine is ready to serve status and accept reconciliation actions.
  // Dry-run funds retain manual-only drawer access (FillRecalculation stays
  // hidden via isDryRun) while ledger-gap and fill-drift alerts stay live-only.
  const engineReady = Boolean(enabled && fundKey && hasStatus && !unreachable)
  const reconcileAvailable = engineReady
  const liveReconcileAvailable = Boolean(engineReady && !isDryRun)
  const pairQuery = pair ? buildPairQuery(pair) : ''
  const manualTradesUrl = exchange && pair ? `/api/${exchange}/regime/manual-trades${pairQuery}` : ''

  const manualTradesResource = useOwnedResource(async (options) => {
    const result = await apiGet(manualTradesUrl, options)
    return result.ok && Array.isArray(result.data?.trades)
      ? { ok: true, data: result.data }
      : { ok: false, error: result.error }
  }, {
    key: manualTradesUrl,
    enabled: reconcileAvailable,
    errorMessage: 'Failed to load manual trades',
    events: ['trade:event'],
    filter: event => event?.exchange === exchange
      && event?.data?.pair === pair
      && ['manual_recovery_filled', 'manual_recovery_cancelled'].includes(event?.type),
    minIntervalMs: 1000,
    refreshOnFocus: true,
  })

  const { setData: setManualTradesData, reload: reloadManualTrades } = manualTradesResource

  const [openFundKey, setOpenFundKey] = useState(null)

  // Explicitly clear open intent on scope change (leaving fund routes or
  // switching to a different fund) so returning to a previously visited fund
  // never auto-reopens a historical drawer. Do NOT clear on transient
  // same-fund connection/status loss so an in-flight mutation keeps its
  // mounted ReconcileLedgerDrawerBody and operationLock intact.
  useEffect(() => {
    if (!enabled || !fundKey) {
      setOpenFundKey(null)
      return
    }
    setOpenFundKey(prev => (prev !== null && prev !== fundKey ? null : prev))
  }, [enabled, fundKey])

  useEffect(() => {
    if (!autoOpenReconcile || !engineReady || !fundKey) return
    setOpenFundKey(fundKey)
    onAutoOpenReconcileConsumed?.()
  }, [autoOpenReconcile, engineReady, fundKey, onAutoOpenReconcileConsumed])

  const reconcileOpen = Boolean(enabled && fundKey && openFundKey === fundKey)
  const engineUnavailable = Boolean(enabled && fundKey && !engineReady)

  const openReconcileDrawer = useCallback(() => {
    if (fundKey && engineReady) setOpenFundKey(fundKey)
  }, [fundKey, engineReady])

  const closeReconcileDrawer = useCallback(() => {
    setOpenFundKey(null)
  }, [])

  const fillsRefreshHandlersRef = useRef(new Set())
  const registerFillsRefresh = useCallback((handler) => {
    fillsRefreshHandlersRef.current.add(handler)
    return () => { fillsRefreshHandlersRef.current.delete(handler) }
  }, [])

  const handleManualTradesChange = useCallback((nextData) => {
    if (nextData) setManualTradesData(() => nextData)
  }, [setManualTradesData])

  const refreshFills = useCallback(async () => {
    const tasks = []
    for (const handler of fillsRefreshHandlersRef.current) tasks.push(handler())
    await Promise.allSettled(tasks)
  }, [])

  const refreshStatus = useCallback(async () => {
    await Promise.allSettled([
      fetchRegimeStatus?.({ replace: true }),
      reloadManualTrades(),
    ])
  }, [fetchRegimeStatus, reloadManualTrades])

  const refreshAfterManualTrade = useCallback(async () => {
    await Promise.allSettled([
      fetchRegimeStatus?.({ replace: true }),
      refreshFills(),
    ])
  }, [fetchRegimeStatus, refreshFills])

  const hasLedgerGap = liveReconcileAvailable && positionCoverage?.hasLedgerGap === true
  const ownMissingOrders = liveReconcileAvailable && fillDrift?.own?.orders > 0 ? fillDrift.own.orders : 0
  const manualTradesAttentionCount = useMemo(() => {
    if (!reconcileAvailable) return 0
    const trades = manualTradesResource.data?.trades
    if (!Array.isArray(trades)) return 0
    return trades.filter(t => needsAttention(t) || t.status === 'tp_pending').length
  }, [reconcileAvailable, manualTradesResource.data])

  const manualTradesNeedAttention = manualTradesAttentionCount > 0
  const hasLedgerAttention = hasLedgerGap || ownMissingOrders > 0 || manualTradesNeedAttention
  const attentionCount = (ownMissingOrders + manualTradesAttentionCount) > 0
    ? ownMissingOrders + manualTradesAttentionCount
    : (hasLedgerGap ? 1 : 0)

  const asset = getBaseCurrency(productId || pair)
  const quoteCurrency = getQuoteCurrency(productId || pair)

  const contextValue = useMemo(
    () => ({ registerFillsRefresh, openReconcileDrawer }),
    [registerFillsRefresh, openReconcileDrawer],
  )

  return {
    reconcileAvailable,
    reconcileOpen,
    engineUnavailable,
    openReconcileDrawer,
    closeReconcileDrawer,
    hasLedgerGap,
    ownMissingOrders,
    manualTradesAttentionCount,
    manualTradesNeedAttention,
    hasLedgerAttention,
    attentionCount,
    asset,
    quoteCurrency,
    handleManualTradesChange,
    refreshStatus,
    refreshFills,
    refreshAfterManualTrade,
    contextValue,
  }
}
