import { useCallback, useRef, useState } from 'react'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiPost } from '../../utils/apiClient'

const failureMessage = (result, data) => result.error || describeActionFailure(result.status, data)

export default function useRegimeDashboardActions({ exchange, pairQuery, addToast, fetchStatus, fetchConfig, fetchFills }) {
  const [rollUpConfirm, setRollUpConfirm] = useState(null)
  const [rollingUp, setRollingUp] = useState(false)
  const [collapseAllConfirm, setCollapseAllConfirm] = useState(false)
  const [drawdownResumeConfirm, setDrawdownResumeConfirmState] = useState(false)
  const [resumingDrawdown, setResumingDrawdown] = useState(false)
  const [drawdownResumeError, setDrawdownResumeError] = useState('')
  const resumingDrawdownRef = useRef(false)
  const setDrawdownResumeConfirm = useCallback((open) => {
    setDrawdownResumeError('')
    setDrawdownResumeConfirmState(open)
  }, [])
  const [resumingAuth, setResumingAuth] = useState(false)
  const [collapsingAll, setCollapsingAll] = useState(false)
  const [resettingCycle, setResettingCycle] = useState(false)
  const [tpEditModal, setTpEditModalState] = useState(null) // { bodyId, currentTpPct, currentPrice, avgPrice, bodyLabel, inputValue, priceValue, mode: 'pct'|'price' }
  const [settingTp, setSettingTp] = useState(false)
  // Inline failure text for the TP dialog (toasts sit behind the native <dialog> backdrop).
  const [tpError, setTpError] = useState('')
  // Opening or closing the dialog (a value, not a functional field update) drops the previous inline error.
  const setTpEditModal = useCallback((next) => {
    if (typeof next !== 'function') setTpError('')
    setTpEditModalState(next)
  }, [])
  // Split-TP dialog: { bodyId, bodyLabel } while open, with its own busy flag
  // and inline error (toasts sit behind the native <dialog>).
  const [splitTp, setSplitTpState] = useState(null)
  const [splittingTp, setSplittingTp] = useState(false)
  const [splitTpError, setSplitTpError] = useState('')
  const setSplitTp = useCallback((next) => {
    setSplitTpError('')
    setSplitTpState(next)
  }, [])
  const [cancellingLadder, setCancellingLadder] = useState(false)
  const [cancelLadderConfirm, setCancelLadderConfirm] = useState(false)
  // Shared client: network failures throw so the existing catch copy stays, and
  // HTTP / success:false failures keep the parsed body for status side effects.
  const post = useCallback(async (path, body) => {
    const result = await apiPost(`/api/${exchange}/regime/${path}${pairQuery}`, body)
    if (result.status === 0) throw new Error(result.error || 'Network error')
    return result
  }, [exchange, pairQuery])
  // Resume from drawdown pause (confirmed via modal — project forbids window.confirm)
  const handleResumeDrawdown = useCallback(async () => {
    if (resumingDrawdownRef.current) return
    resumingDrawdownRef.current = true
    setResumingDrawdown(true)
    setDrawdownResumeError('')
    try {
      const result = await post('resume-drawdown')
      if (result.ok) {
        await fetchStatus()
        setDrawdownResumeConfirm(false)
      } else {
        // Keep the modal open and surface the engine's actual reason inline
        // (e.g. "Fund equity is depleted ($0.00) — cannot re-base the drawdown peak")
        // instead of firing a hidden toast behind the native <dialog>.
        setDrawdownResumeError(failureMessage(result, result.data))
      }
    } catch (err) {
      setDrawdownResumeError(err.message || 'Network error')
    } finally {
      resumingDrawdownRef.current = false
      setResumingDrawdown(false)
    }
  }, [post, fetchStatus, setDrawdownResumeConfirm])

  // Resume after an API-key/IP-allowlist denial. The engine also auto-resumes
  // once an authenticated call succeeds, but this lets the operator retry
  // immediately after fixing the allowlist.
  const handleResumeFromAuthDenied = useCallback(async () => {
    setResumingAuth(true)
    try {
      const result = await post('resume')
      if (result.ok) {
        await fetchStatus()
        addToast({ type: 'success', title: 'Resumed', message: 'Engine resumed — retrying API access' })
      } else {
        addToast({ type: 'error', title: 'Resume failed', message: failureMessage(result, result.data) })
      }
    } catch (err) {
      addToast({ type: 'error', title: 'Resume failed', message: err.message || 'Network error' })
    } finally {
      setResumingAuth(false)
    }
  }, [post, fetchStatus, addToast])

  // Manual body roll-up merge
  const handleRollUp = useCallback(async (bodyId) => {
    setRollingUp(true)
    try {
      const result = await post('rollup-body', { bodyId })
      const data = result.data ?? {}
      if (result.ok && data.success) {
        // Mutation snapshots can arrive after a newer socket event. Read the
        // current status through the shared HTTP/socket ordering fence instead.
        fetchStatus()
        // Re-fetch fills so buy order annotations (bodyId, sellOrderId) reflect the merge
        fetchFills()
      } else {
        addToast({ type: 'error', title: 'Roll-up failed', message: failureMessage(result, data) })
        if (data.status) fetchStatus()
      }
    } catch (err) {
      addToast({ type: 'error', title: 'Roll-up failed', message: err.message })
    } finally {
      setRollingUp(false)
      setRollUpConfirm(null)
    }
  }, [post, fetchStatus, fetchFills, addToast])

  // Collapse every celestial body into one (cancels all TPs, places one combined TP)
  const handleCollapseAll = useCallback(async () => {
    setCollapsingAll(true)
    try {
      const result = await post('rollup-all')
      const data = result.data ?? {}
      if (result.ok && data.success) {
        addToast({ type: 'success', title: 'Collapse complete', message: data.message || 'Bodies merged' })
        fetchStatus()
        fetchFills()
      } else {
        addToast({ type: 'error', title: 'Collapse failed', message: failureMessage(result, data) })
        if (data.status) fetchStatus()
      }
    } catch (err) {
      addToast({ type: 'error', title: 'Collapse failed', message: err.message })
    } finally {
      setCollapsingAll(false)
      setCollapseAllConfirm(false)
    }
  }, [post, addToast, fetchStatus, fetchFills])

  // Operator: reset the accumulation cycle to resume buying after the cycle
  // buy-limit paused new entries. Open positions and their TPs are preserved.
  const handleResetCycle = useCallback(async () => {
    setResettingCycle(true)
    try {
      const result = await post('reset-cycle')
      const data = result.data ?? {}
      if (result.ok && data.success) {
        addToast({ type: 'success', title: 'Cycle reset', message: data.message || 'Buying re-enabled' })
        fetchStatus()
        fetchFills()
      } else {
        addToast({ type: 'error', title: 'Cycle reset failed', message: failureMessage(result, data) })
        if (data.status) fetchStatus()
      }
    } catch (err) {
      addToast({ type: 'error', title: 'Cycle reset failed', message: err.message })
    } finally {
      setResettingCycle(false)
    }
  }, [post, addToast, fetchStatus, fetchFills])
  // Shared post / busy flag / inline error / refresh handling for the TP edit modal's actions.
  const postBodyTpChange = useCallback(async (endpoint, payload) => {
    setSettingTp(true)
    setTpError('')
    try {
      const result = await post(endpoint, payload)
      const data = result.data ?? {}
      if (result.ok && data.success) {
        fetchStatus()
        fetchFills()
        setTpEditModal(null)
        // The market had already passed the target, so the sell rests above it: say where.
        if (data.rested) addToast({ type: 'info', title: 'Take-profit placed above the market', message: data.message })
      } else {
        // Keep the modal open on failure so the operator can retry — the old TP
        // is still resting on the exchange, so silently closing misled them.
        // Surface the failure inline inside the dialog (toasts sit behind <dialog>).
        setTpError(failureMessage(result, data))
        if (data.status) fetchStatus()
      }
    } catch (err) {
      setTpError(err.message)
    } finally {
      setSettingTp(false)
    }
  }, [post, fetchStatus, fetchFills, setTpEditModal, addToast])
  // Manually set TP target (by % or limit price) for a celestial body
  const handleSetTp = useCallback(async (mode) => {
    if (settingTp) return // re-entry guard: Enter key bypasses the disabled button state
    const value = parseFloat(mode === 'pct' ? tpEditModal.inputValue : tpEditModal.priceValue)
    if (isNaN(value) || value <= 0) return
    if (mode === 'price' && value <= (tpEditModal.avgPrice || 0)) {
      // Mirror the "Set Price" button's disabled guard: never allow a TP at or below avg cost.
      setTpError('Limit price must be above average cost')
      return
    }
    const target = mode === 'pct' ? { tpPct: value } : { limitPrice: value }
    const payload = { bodyId: tpEditModal.bodyId, ...target, ...(tpEditModal.sellNow ? { sellNow: true } : {}) }
    await postBodyTpChange('set-body-tp', payload)
  }, [settingTp, tpEditModal, postBodyTpChange])

  // Hand a manually targeted body's sell back to the engine's automatic target.
  const handleClearManualTp = useCallback(async () => {
    if (settingTp) return
    await postBodyTpChange('clear-body-tp', { bodyId: tpEditModal.bodyId })
  }, [settingTp, tpEditModal, postBodyTpChange])

  // Split one TP into two at the chosen line: the cheaper buys get their own TP.
  const handleSplitTp = useCallback(async (movedOrderIds) => {
    if (splittingTp || !splitTp) return
    setSplittingTp(true)
    setSplitTpError('')
    try {
      const result = await post('split-body', { bodyId: splitTp.bodyId, movedOrderIds })
      const data = result.data ?? {}
      if (result.ok && data.success) {
        // A saved split can still have a half whose sell failed to place.
        addToast(data.tpPending
          ? { type: 'warning', title: 'TP split, a sell is pending', message: data.message || 'Split saved; a sell order is pending reconciliation' }
          : { type: 'success', title: 'TP split', message: data.message || 'Split into two TPs' })
        fetchStatus()
        fetchFills()
        setSplitTp(null)
      } else {
        setSplitTpError(failureMessage(result, data))
        if (data.status) fetchStatus()
      }
    } catch (err) {
      setSplitTpError(err.message)
    } finally {
      setSplittingTp(false)
    }
  }, [splittingTp, splitTp, post, addToast, fetchStatus, fetchFills, setSplitTp])

  const handleCancelLadder = useCallback(() => {
    setCancelLadderConfirm(true)
  }, [])

  const handleExecuteCancelLadder = useCallback(async () => {
    setCancellingLadder(true)
    try {
      const result = await post('cancel-ladder')
      const data = result.data ?? {}
      if (result.ok && data.success) {
        addToast({ type: 'success', title: 'Ladder Cancelled', message: data.message })
        fetchStatus()
        fetchConfig()
      } else {
        addToast({ type: 'error', title: 'Cancel ladder failed', message: failureMessage(result, data) })
        if (data.status) fetchStatus()
      }
    } catch (err) {
      addToast({ type: 'error', title: 'Cancel ladder failed', message: err.message })
    } finally {
      setCancellingLadder(false)
      setCancelLadderConfirm(false)
    }
  }, [post, addToast, fetchStatus, fetchConfig])

  return {
    rollUpConfirm, setRollUpConfirm, rollingUp, collapseAllConfirm,
    setCollapseAllConfirm, drawdownResumeConfirm, setDrawdownResumeConfirm,
    resumingDrawdown, drawdownResumeError, resumingAuth,
    collapsingAll, resettingCycle,
    tpEditModal, setTpEditModal, settingTp, tpError, cancellingLadder,
    cancelLadderConfirm, setCancelLadderConfirm, handleResumeDrawdown, handleResumeFromAuthDenied,
    handleRollUp, handleCollapseAll, handleResetCycle, handleSetTp, handleClearManualTp,
    handleCancelLadder, handleExecuteCancelLadder,
    splitTp, setSplitTp, splittingTp, splitTpError, handleSplitTp,
  }
}
