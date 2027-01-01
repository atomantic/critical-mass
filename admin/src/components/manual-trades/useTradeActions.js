import { useState } from 'react'
import { apiDelete, apiPost, describeMutationFailure as mutationError } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { useOperationLock } from '../../hooks/useOperationLock'

/**
 * The tracked-trades table's per-row status check, recovery and resume-import
 * state and actions. The container calls this hook, so recovery drafts, busy
 * flags and row notices survive collapsing the section, and a request that
 * settles while it is collapsed still reports on its row. The container owns
 * the read: `onRefresh` reads again, `onTradesChange` applies a readback and
 * revokes any older read, and `onHoldReads(run)` holds reads while a resume
 * import runs.
 */
export function useTradeActions({ exchange, pairQuery, onRefresh, onTradesChange, onHoldReads, disabled = false, operationLock }) {
  // Trade ids with a status check / recovery request in flight. Per trade, so
  // finishing one row's request never re-enables another row mid-request.
  const [checking, setChecking] = useState({})
  // Per-trade outcome of the last check/retry this session: { [tradeId]: { error?, message? } }
  const [rowNotices, setRowNotices] = useState({})
  // Inline Retry recovery / Link replacement form: { tradeId, mode: 'retry'|'link', value } or null
  const [recoveryForm, setRecoveryForm] = useState(null)
  const [recovering, setRecovering] = useState({})
  const [resumingImport, setResumingImport] = useState(null)
  // The trade awaiting its delete confirmation, and the one being deleted.
  const [confirmingDelete, setConfirmingDelete] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const { acquire: acquireManualLock } = useOperationLock(operationLock, 'manual')

  const setRowNotice = (tradeId, notice) => setRowNotices(prev => ({ ...prev, [tradeId]: notice }))

  const handleResumeImport = async (tradeId) => {
    if (disabled) return
    let completed = false
    let acquired = false
    const ran = await onHoldReads(async () => {
      const release = acquireManualLock()
      if (!release) return
      acquired = true
      setResumingImport(tradeId)
      setRowNotice(tradeId, null)
      try {
        const result = await apiPost(`/api/${exchange}/regime/manual-trade/${encodeURIComponent(tradeId)}/resume${pairQuery}`)
        if (!result.ok || result.data.trade?.id !== tradeId) {
          throw new Error(result.ok ? 'Import recovery could not be confirmed' : mutationError(result, 'Import recovery could not be confirmed', { exchange }))
        }
        const { trade: resumed } = result.data
        onTradesChange(prev => prev.map(trade => trade.id === tradeId ? resumed : trade))
        setRowNotice(tradeId, { message: 'Import completed. The recorded buy is linked to its body.' })
        completed = true
      } catch (err) {
        setRowNotice(tradeId, { error: `${formatOperatorErrorText(err?.message || 'Import recovery failed', { exchange })}. Refresh status or retry this import.` })
      } finally {
        setResumingImport(null)
        release()
      }
    })
    if (!ran || !acquired) return
    // A status-read failure cannot turn an acknowledged import into a failed mutation.
    const refreshed = await onRefresh()
    if (completed && !refreshed) {
      setRowNotice(tradeId, { message: 'Import completed, but status could not refresh. Reload to check the current state.' })
    }
  }

  const handleCheckStatus = async (tradeId) => {
    if (disabled) return
    const release = acquireManualLock()
    if (!release) return
    setChecking(prev => ({ ...prev, [tradeId]: true }))
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade/${tradeId}/check${pairQuery}`)
      if (result.ok && result.data.released && result.data.trade?.id === tradeId) {
        onTradesChange(prev => prev.map(trade => trade.id === tradeId ? result.data.trade : trade))
      }
      setRowNotice(tradeId, result.ok
        ? { message: result.data.message || 'Status checked' }
        : { error: mutationError(result, 'Status check failed', { exchange }) })
    } finally {
      setChecking(({ [tradeId]: _done, ...rest }) => rest)
      release()
    }
    onRefresh()
  }

  const openRecoveryForm = (trade, mode) => {
    setRecoveryForm({ tradeId: trade.id, mode, value: '' })
    setRowNotice(trade.id, null)
  }

  // Typing in the recovery input drops this trade's stale notice, such as a
  // refused price, so the operator is not told about a value they already fixed.
  const editRecoveryValue = (value) => {
    const tradeId = recoveryForm?.tradeId
    setRecoveryForm(prev => (prev ? { ...prev, value } : prev))
    if (tradeId == null || !rowNotices[tradeId]) return
    setRowNotices(({ [tradeId]: _cleared, ...rest }) => rest)
  }

  const handleContinueRecovery = async () => {
    if (!recoveryForm || disabled) return
    const { tradeId, mode, value } = recoveryForm
    // Enter can submit the form while its button is disabled, so a blank value or a request already in flight does nothing.
    if (!value.trim() || recovering[tradeId]) return
    const body = mode === 'retry' ? { recoveryBuyPrice: parseFloat(value) } : { existingBuyOrderId: value.trim() }
    if (mode === 'retry' && !(body.recoveryBuyPrice > 0)) {
      setRowNotice(tradeId, { error: 'Recovery buy price must be a positive number' })
      return
    }
    const release = acquireManualLock()
    if (!release) return
    setRecovering(prev => ({ ...prev, [tradeId]: true }))
    try {
      const result = await apiPost(`/api/${exchange}/regime/manual-trade/${tradeId}/retry${pairQuery}`, body)
      const data = result.data
      if (result.ok) {
        // Another row's form may have been opened while this request ran.
        setRecoveryForm(prev => (prev?.tradeId === tradeId ? null : prev))
        setRowNotice(tradeId, { message: data.placed
          ? `Placed recovery buy ${data.trade?.buyOrderId || ''}`.trim()
          : `Linked replacement buy ${data.trade?.buyOrderId || ''}`.trim() })
      } else {
        setRowNotice(tradeId, { error: mutationError(result, 'Recovery failed', { exchange }) })
      }
      // A failed request can still have saved a recovery intent.
      onRefresh()
    } finally {
      setRecovering(({ [tradeId]: _done, ...rest }) => rest)
      release()
    }
  }

  const handleDelete = async (tradeId) => {
    if (disabled) return
    const release = acquireManualLock()
    if (!release) return
    setDeleting(tradeId)
    try {
      const result = await apiDelete(`/api/${exchange}/regime/manual-trade/${encodeURIComponent(tradeId)}${pairQuery}`)
      if (result.ok) {
        // Drop the row even if the read below fails and keeps the last list.
        onTradesChange(prev => prev.filter(trade => trade.id !== tradeId))
        onRefresh()
      } else {
        setRowNotice(tradeId, { error: mutationError(result, 'Delete failed', { exchange }) })
      }
    } finally {
      setDeleting(null)
      // Another row's confirmation may have been opened meanwhile.
      setConfirmingDelete(prev => (prev === tradeId ? null : prev))
      release()
    }
  }

  return {
    confirmingDelete, setConfirmingDelete, deleting, handleDelete,
    checking, rowNotices, recoveryForm, setRecoveryForm, editRecoveryValue, recovering, resumingImport,
    handleResumeImport, handleCheckStatus, openRecoveryForm, handleContinueRecovery,
  }
}
