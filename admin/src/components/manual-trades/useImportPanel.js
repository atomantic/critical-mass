import { useMemo, useState } from 'react'
import { apiPost, describeMutationFailure as mutationError } from '../../utils/apiClient'
import { useNotify } from '../useToast'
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
export function useImportPanel({ exchange, pairQuery, unaccountedOrders, onImported }) {
  const notify = useNotify()
  const [importDraft, setImportDraft] = useState(null) // the order being imported and its fields, or null
  const [importing, setImporting] = useState(false)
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

  const submitImport = async (path, body, importedIds) => {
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
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  const submit = () => {
    if (!importDraft) return
    const { importTab, selectedMatch, remainderAsReserves, importMode, recoveryBuyPrice, existingBuyOrderId, createBody, importNote } = importDraft
    if (importTab === 'pair') {
      if (!selectedMatch) return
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
    } else if (importMode === 'link' && existingBuyOrderId) {
      body.existingBuyOrderId = existingBuyOrderId
    }
    return submitImport('manual-trade', body, [order.orderId])
  }

  // Determine import button disabled state and label
  const getButtonState = () => {
    if (importing) return { disabled: true, label: 'Importing...' }
    const { importTab, selectedMatch, importMode, recoveryBuyPrice, existingBuyOrderId, createBody } = importDraft
    if (importTab === 'pair') {
      if (!selectedMatch) return { disabled: true, label: 'Select a match' }
      return { disabled: false, label: 'Import Pair' }
    }
    if (order.side === 'buy') {
      return { disabled: false, label: createBody ? 'Import & Create Body' : 'Import Buy' }
    }
    // Sell orphan
    if (importMode === 'record') return { disabled: false, label: 'Record Sell' }
    if (importMode === 'place' && !recoveryBuyPrice) return { disabled: true, label: 'Enter buy price' }
    if (importMode === 'link' && !existingBuyOrderId) return { disabled: true, label: 'Enter buy order ID' }
    return { disabled: false, label: importMode === 'place' ? 'Import & Place Buy' : 'Import & Link Buy' }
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
