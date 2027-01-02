import { useEffect, useMemo, useRef, useState } from 'react'
import { apiPost, describeMutationFailure as mutationError } from '../../utils/apiClient'
import { formatFundLabel } from '../exchangeStyles'
import { useScopedToast } from '../useToast'
import { useOperationLock } from '../../hooks/useOperationLock'
import { computeMatchSuggestions, pairRemainder } from './tradeRules'

// Default to 3% below avg price, rounded to a precision appropriate for
// the price magnitude. Math.floor() destroyed sub-dollar prices (CRO etc.)
// to "0" → a $0 GTC limit buy, and even $2.50 → $2 (#111).
export const defaultRecoveryBuyPrice = (order) => {
  if (order.side !== 'sell') return ''
  const raw = order.avgPrice * 0.97
  const decimals = raw >= 100 ? 2 : raw >= 1 ? 4 : 6
  return raw > 0 ? raw.toFixed(decimals) : ''
}

// The draft one Import click starts from.
const newImportDraft = (order) => ({
  order,
  importTab: 'orphan', // 'orphan' | 'pair'
  selectedMatch: null, // paired order
  remainderAsReserves: false, // pair: book a larger buy's unsold remainder as reserves (#3088)
  importMode: 'record', // orphan sell: 'record', 'place' or 'link'
  recoveryBuyPrice: defaultRecoveryBuyPrice(order),
  existingBuyOrderId: '',
  createBody: true, // orphan buy
  importNote: '',
})

/**
 * The import panel's draft, submission and error. The container calls this
 * hook, so they outlive the panel: collapsing the section keeps the draft, and
 * an import still in flight keeps the submit button disabled when the
 * operator opens another order.
 */
export function useImportPanel({ exchange, pairQuery, unaccountedOrders, onImported, onImportFailed, disabled = false, operationLock }) {
  const importToast = useScopedToast()
  const fundKey = `${exchange}:${pairQuery}`
  const fundLabel = formatFundLabel(exchange, pairQuery)
  const [importDraft, setImportDraft] = useState(null) // the order being imported and its fields, or null
  const [importing, setImporting] = useState(false)
  const importingRef = useRef(false)
  const { acquire: acquireManualLock } = useOperationLock(operationLock, 'manual')
  // Form validation stays inline in the panel; import results are toasts.
  const [importError, setImportError] = useState(null)

  const order = importDraft?.order ?? null
  const updateDraft = (changes) => setImportDraft(draft => ({ ...draft, ...changes }))

  const open = (nextOrder) => {
    setImportError(null)
    setImportDraft(newImportDraft(nextOrder))
  }
  const close = () => setImportDraft(null)

  // Match suggestions for the currently selected order
  const matchSuggestions = useMemo(() => {
    if (!order) return []
    return computeMatchSuggestions(order, unaccountedOrders)
  }, [order, unaccountedOrders])

  // A scan or dismissal can remove either order while the draft is open. Keep
  // a draft only while its primary order is still importable, and discard a
  // pair choice (including its reserves setting) as soon as that match goes.
  // An in-flight submit owns its draft until the request settles.
  useEffect(() => {
    if (!importDraft || importing) return
    const available = new Set(unaccountedOrders.map(item => item.orderId))
    if (!available.has(importDraft.order.orderId)) {
      setImportDraft(null)
      return
    }
    if (importDraft.selectedMatch && (
      !available.has(importDraft.selectedMatch.orderId)
      || !matchSuggestions.some(suggestion => suggestion.orderId === importDraft.selectedMatch.orderId)
    )) {
      setImportDraft(draft => draft && ({ ...draft, selectedMatch: null, remainderAsReserves: false }))
    }
  }, [importDraft, importing, matchSuggestions, unaccountedOrders])

  const submitImport = async (path, body, importedIds) => {
    if (disabled || importingRef.current) return
    const release = acquireManualLock()
    if (!release) return
    const scopes = importedIds.map(id => `import:${fundKey}:${id}`)
    importToast.clear(...scopes)
    importingRef.current = true
    setImporting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/${path}${pairQuery}`, body)
      if (result.ok) {
        // The operator may have opened another order while this one was sent.
        // Keep that form, minus a match this import has just used.
        setImportDraft(draft => {
          if (!draft || importedIds.includes(draft.order.orderId)) return null
          return importedIds.includes(draft.selectedMatch?.orderId)
            ? { ...draft, selectedMatch: null, remainderAsReserves: false }
            : draft
        })
        onImported(importedIds)
      } else {
        const message = mutationError(result, 'Import failed', { exchange })
        importToast.emit(scopes, {
          type: 'error',
          ...(fundLabel ? { title: fundLabel } : {}),
          message,
        })
        // The server may have saved a tracked trade before failing.
        onImportFailed()
      }
    } finally {
      importingRef.current = false
      setImporting(false)
      release()
    }
  }

  const submit = () => {
    if (!importDraft) return
    const { importTab, selectedMatch, remainderAsReserves, importMode, recoveryBuyPrice, existingBuyOrderId, createBody, importNote } = importDraft
    if (importTab === 'pair') {
      if (!selectedMatch || !matchSuggestions.some(suggestion => suggestion.orderId === selectedMatch.orderId)) return
      const buyOrder = order.side === 'buy' ? order : selectedMatch
      const sellOrder = order.side === 'sell' ? order : selectedMatch
      return submitImport('manual-trade-pair', {
        buyOrderId: buyOrder.orderId,
        sellOrderId: sellOrder.orderId,
        note: importNote,
        // Only a buy larger than its sell has a remainder to book.
        ...(remainderAsReserves && pairRemainder(order, selectedMatch).buyRemainder > 0 && { remainderAsReserves: true }),
      }, [buyOrder.orderId, sellOrder.orderId])
    }
    if (order.side === 'buy') {
      return submitImport('manual-trade-buy', {
        buyOrderId: order.orderId,
        note: importNote,
        createBody,
      }, [order.orderId])
    }
    const body = {
      sellOrderId: order.orderId,
      note: importNote,
    }
    if (importMode === 'place') {
      const price = parseFloat(recoveryBuyPrice)
      if (!Number.isFinite(price) || price <= 0) {
        setImportError('Recovery buy price must be a positive number')
        return
      }
      body.recoveryBuyPrice = price
    } else if (importMode === 'link' && existingBuyOrderId.trim()) {
      body.existingBuyOrderId = existingBuyOrderId.trim()
    }
    return submitImport('manual-trade', body, [order.orderId])
  }

  // Determine import button disabled state and label
  const getButtonState = () => {
    if (importing) return { disabled: true, label: 'Importing...' }
    const { importTab, selectedMatch, importMode, recoveryBuyPrice, existingBuyOrderId, createBody } = importDraft
    const linkedBuyId = existingBuyOrderId.trim()
    let state
    if (importTab === 'pair') {
      state = !selectedMatch || !matchSuggestions.some(suggestion => suggestion.orderId === selectedMatch.orderId)
        ? { disabled: true, label: 'Select a match' }
        : { disabled: false, label: 'Import Pair' }
    } else if (order.side === 'buy') {
      state = { disabled: false, label: createBody ? 'Import & Create Body' : 'Import Buy' }
    } else if (importMode === 'record') {
      state = { disabled: false, label: 'Record Sell' }
    } else if (importMode === 'place' && !recoveryBuyPrice) {
      state = { disabled: true, label: 'Enter buy price' }
    } else if (importMode === 'link' && !linkedBuyId) {
      state = { disabled: true, label: 'Enter buy order ID' }
    } else {
      state = { disabled: false, label: importMode === 'place' ? 'Import & Place Buy' : 'Import & Link Buy' }
    }
    return disabled ? { ...state, disabled: true } : state
  }

  return {
    draft: importDraft,
    importing,
    importError,
    matchSuggestions,
    buttonState: importDraft ? getButtonState() : { disabled: true, label: 'Import' },
    open,
    close,
    updateDraft,
    toggleMatch: (suggestion) => setImportDraft(draft => ({
      ...draft,
      selectedMatch: draft.selectedMatch?.orderId === suggestion.orderId ? null : suggestion,
      // The reserves choice belongs to one pair; a new match starts from the default.
      remainderAsReserves: false,
    })),
    editRecoveryPrice: (recoveryBuyPrice) => {
      updateDraft({ recoveryBuyPrice })
      setImportError(null)
    },
    submit,
  }
}
