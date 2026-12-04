import { useMemo, useState } from 'react'
import { apiPost, describeMutationFailure as mutationError } from '../../utils/apiClient'
import { useNotify } from '../useToast'
import { computeMatchSuggestions } from './tradeRules'

/**
 * The import panel's draft, submission and error. The container calls this
 * hook, so they outlive the panel: collapsing the section keeps the draft, and
 * an import still in flight keeps the submit button disabled when the
 * operator opens another order.
 */
export function useImportPanel({ exchange, pairQuery, unaccountedOrders, onImported }) {
  const notify = useNotify()
  const [importModal, setImportModal] = useState(null) // { order } or null
  const [importTab, setImportTab] = useState('orphan') // 'orphan' | 'pair'
  const [selectedMatch, setSelectedMatch] = useState(null) // paired order

  // Orphan sell fields (existing flow)
  const [importMode, setImportMode] = useState('place') // 'place' or 'link'
  const [recoveryBuyPrice, setRecoveryBuyPrice] = useState('')
  const [existingBuyOrderId, setExistingBuyOrderId] = useState('')

  // Orphan buy fields
  const [createBody, setCreateBody] = useState(true)

  // Shared
  const [importNote, setImportNote] = useState('')
  const [importing, setImporting] = useState(false)
  // Form validation stays inline in the panel; import results are toasts.
  const [importError, setImportError] = useState(null)

  const openImportModal = (order) => {
    setImportError(null)
    setImportModal(order)
    setImportTab('orphan')
    setSelectedMatch(null)
    setImportNote('')
    setCreateBody(true)
    if (order.side === 'sell') {
      // Default to 3% below avg price, rounded to a precision appropriate for
      // the price magnitude. Math.floor() destroyed sub-dollar prices (CRO etc.)
      // to "0" → a $0 GTC limit buy, and even $2.50 → $2 (#111).
      const raw = order.avgPrice * 0.97
      const decimals = raw >= 100 ? 2 : raw >= 1 ? 4 : 6
      setRecoveryBuyPrice(raw > 0 ? raw.toFixed(decimals) : '')
      setImportMode('place')
    }
    setExistingBuyOrderId('')
  }

  // Match suggestions for the currently selected order
  const matchSuggestions = useMemo(() => {
    if (!importModal) return []
    return computeMatchSuggestions(importModal, unaccountedOrders)
  }, [importModal, unaccountedOrders])

  const toggleMatchSelection = (suggestion) => {
    setSelectedMatch(current => current?.orderId === suggestion.orderId ? null : suggestion)
  }

  // Handle orphan sell import (existing flow)
  const handleImportOrphanSell = async () => {
    if (!importModal) return
    const body = {
      sellOrderId: importModal.orderId,
      note: importNote,
    }
    if (importMode === 'place') {
      const price = parseFloat(recoveryBuyPrice)
      if (!Number.isFinite(price) || price <= 0) {
        setImportError('Recovery buy price must be a positive number')
        return
      }
      body.recoveryBuyPrice = price
    } else if (existingBuyOrderId) {
      body.existingBuyOrderId = existingBuyOrderId
    }

    setImporting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade${pairQuery}`, body)
      if (result.ok) {
        setImportModal(null)
        onImported([importModal.orderId])
      } else {
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  // Handle orphan buy import
  const handleImportOrphanBuy = async () => {
    if (!importModal) return
    setImporting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade-buy${pairQuery}`, {
        buyOrderId: importModal.orderId,
        note: importNote,
        createBody,
      })
      if (result.ok) {
        setImportModal(null)
        onImported([importModal.orderId])
      } else {
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  // Handle paired import
  const handleImportPaired = async () => {
    if (!importModal || !selectedMatch) return
    setImporting(true)
    try {
      const buyOrder = importModal.side === 'buy' ? importModal : selectedMatch
      const sellOrder = importModal.side === 'sell' ? importModal : selectedMatch

      const result = await apiPost(`/api/${exchange}/regime/manual-trade-pair${pairQuery}`, {
        buyOrderId: buyOrder.orderId,
        sellOrderId: sellOrder.orderId,
        note: importNote,
      })
      if (result.ok) {
        setImportModal(null)
        setSelectedMatch(null)
        onImported([buyOrder.orderId, sellOrder.orderId])
      } else {
        notify('error', mutationError(result, 'Import failed'))
      }
    } finally {
      setImporting(false)
    }
  }

  const handleImport = () => {
    if (importTab === 'pair') return handleImportPaired()
    if (importModal?.side === 'buy') return handleImportOrphanBuy()
    return handleImportOrphanSell()
  }

  // Determine import button disabled state and label
  const getImportButtonState = () => {
    if (importing) return { disabled: true, label: 'Importing...' }
    if (importTab === 'pair') {
      if (!selectedMatch) return { disabled: true, label: 'Select a match' }
      return { disabled: false, label: 'Import Pair' }
    }
    if (importModal?.side === 'buy') {
      return { disabled: false, label: createBody ? 'Import & Create Body' : 'Import Buy' }
    }
    // Sell orphan
    if (importMode === 'place' && !recoveryBuyPrice) return { disabled: true, label: 'Enter buy price' }
    if (importMode === 'link' && !existingBuyOrderId) return { disabled: true, label: 'Enter buy order ID' }
    return { disabled: false, label: importMode === 'place' ? 'Import & Place Buy' : 'Import & Link Buy' }
  }

  const importBtnState = importModal ? getImportButtonState() : { disabled: true, label: 'Import' }

  return {
    importModal, setImportModal, openImportModal,
    importTab, setImportTab, selectedMatch, setSelectedMatch,
    importMode, setImportMode, recoveryBuyPrice, setRecoveryBuyPrice,
    existingBuyOrderId, setExistingBuyOrderId, createBody, setCreateBody,
    importNote, setImportNote, importError, setImportError,
    matchSuggestions, toggleMatchSelection, handleImport, importBtnState,
  }
}
