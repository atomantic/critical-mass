import { useCallback, useMemo, useRef, useState } from 'react'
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
}) {
  const fundKey = exchange && pair ? `${exchange}::${pair}` : null
  const reconcileAvailable = Boolean(enabled && fundKey && hasStatus && !unreachable && !isDryRun)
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
  })

  const { setData: setManualTradesData, reload: reloadManualTrades } = manualTradesResource

  const [openFundKey, setOpenFundKey] = useState(null)
  const reconcileOpen = reconcileAvailable && openFundKey !== null && openFundKey === fundKey

  const openReconcileDrawer = useCallback(() => {
    if (fundKey) setOpenFundKey(fundKey)
  }, [fundKey])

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

  const hasLedgerGap = reconcileAvailable && positionCoverage?.hasLedgerGap === true
  const ownMissingOrders = reconcileAvailable && fillDrift?.own?.orders > 0 ? fillDrift.own.orders : 0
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
