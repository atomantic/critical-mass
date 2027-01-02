import { useCallback, useState } from 'react'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'

const failureMessage = (result, data, exchange) => describeMutationFailure(
  result,
  describeActionFailure(result.status, data, { mutation: true }),
  { exchange },
)

async function runRegimeAction({ lockKey, runLocked, request, exchange, fetchStatus, onSuccess, onError, clearError, onFinally }) {
  return runLocked(lockKey, async () => {
    clearError?.()
    try {
      const result = await request()
      const data = result.data ?? {}
      if (result.ok && data.success) {
        onSuccess(data)
      } else {
        onError(failureMessage(result, data, exchange))
        if (data.status) fetchStatus()
      }
    } catch (err) {
      onError(formatOperatorErrorText(err?.message || 'Request failed', { exchange }))
    } finally {
      onFinally?.()
    }
  })
}

export default function useRegimeDashboardActions({ exchange, pairQuery, addToast, fetchStatus, fetchConfig, fetchFills }) {
  const { isLocked, isBusy, runLocked } = useMutationLocks()
  const [rollUpConfirm, setRollUpConfirm] = useState(null)
  const rollingUp = isBusy('roll-up')
  const [collapseAllConfirm, setCollapseAllConfirm] = useState(false)
  const [drawdownResumeConfirm, setDrawdownResumeConfirmState] = useState(false)
  const resumingDrawdown = isBusy('resume-drawdown')
  const [drawdownResumeError, setDrawdownResumeError] = useState('')
  const setDrawdownResumeConfirm = useCallback((open) => {
    setDrawdownResumeError('')
    setDrawdownResumeConfirmState(open)
  }, [])
  const resumingAuth = isBusy('resume-auth')
  const collapsingAll = isBusy('collapse-all')
  const resettingCycle = isBusy('reset-cycle')
  const [tpEditModal, setTpEditModalState] = useState(null) // { bodyId, currentTpPct, currentPrice, avgPrice, bodyLabel, inputValue, priceValue, mode: 'pct'|'price' }
  const settingTp = isBusy('tp')
  // Inline failure text keeps error context next to the open TP dialog's controls.
  const [tpError, setTpError] = useState('')
  // Opening or closing the dialog (a value, not a functional field update) drops the previous inline error.
  const setTpEditModal = useCallback((next) => {
    if (typeof next !== 'function') setTpError('')
    setTpEditModalState(next)
  }, [])
  // Split-TP dialog: { bodyId, bodyLabel } while open, with its own busy flag
  // and inline error so failure context stays next to the dialog controls.
  const [splitTp, setSplitTpState] = useState(null)
  const splittingTp = isBusy('split-tp')
  const [splitTpError, setSplitTpError] = useState('')
  const setSplitTp = useCallback((next) => {
    setSplitTpError('')
    setSplitTpState(next)
  }, [])
  const cancellingLadder = isBusy('cancel-ladder')
  const [cancelLadderConfirm, setCancelLadderConfirm] = useState(false)
  // Shared client: keep status === 0 results intact so describeMutationFailure
  // appends the refresh-before-retrying warning instead of discarding it.
  const post = useCallback((path, body) => (
    apiPost(`/api/${exchange}/regime/${path}${pairQuery}`, body)
  ), [exchange, pairQuery])
  // Resume from drawdown pause (confirmed via modal — project forbids window.confirm)
  const handleResumeDrawdown = useCallback(async () => {
    await runLocked('resume-drawdown', async () => {
      setDrawdownResumeError('')
      try {
        const result = await post('resume-drawdown')
        if (result.ok) {
          await fetchStatus()
          setDrawdownResumeConfirm(false)
        } else {
          // Keep the modal open and surface the engine's actual reason inline
          // (e.g. "Fund equity is depleted ($0.00) — cannot re-base the drawdown peak")
          // so failure context stays next to the open dialog controls.
          setDrawdownResumeError(failureMessage(result, result.data, exchange))
        }
      } catch (err) {
        setDrawdownResumeError(formatOperatorErrorText(err?.message || 'Network error', { exchange }))
      }
    })
  }, [runLocked, post, exchange, fetchStatus, setDrawdownResumeConfirm])

  // Resume after an API-key/IP-allowlist denial. The engine also auto-resumes
  // once an authenticated call succeeds, but this lets the operator retry
  // immediately after fixing the allowlist.
  const handleResumeFromAuthDenied = useCallback(async () => {
    await runLocked('resume-auth', async () => {
      try {
        const result = await post('resume')
        if (result.ok) {
          await fetchStatus()
          addToast({ type: 'success', title: 'Resumed', message: 'Engine resumed — retrying API access' })
        } else {
          addToast({ type: 'error', title: 'Resume failed', message: failureMessage(result, result.data, exchange) })
        }
      } catch (err) {
        addToast({ type: 'error', title: 'Resume failed', message: formatOperatorErrorText(err?.message || 'Network error', { exchange }) })
      }
    })
  }, [runLocked, post, exchange, fetchStatus, addToast])

  // Manual body roll-up merge
  const handleRollUp = useCallback(async (bodyId) => {
    await runRegimeAction({
      lockKey: 'roll-up',
      runLocked,
      request: () => post('rollup-body', { bodyId }),
      exchange,
      fetchStatus,
      onSuccess: () => {
        // Mutation snapshots can arrive after a newer socket event. Read the
        // current status through the shared HTTP/socket ordering fence instead.
        fetchStatus()
        // Re-fetch fills so buy order annotations (bodyId, sellOrderId) reflect the merge
        fetchFills()
      },
      onError: (message) => addToast({ type: 'error', title: 'Roll-up failed', message }),
      onFinally: () => setRollUpConfirm(null),
    })
  }, [runLocked, post, exchange, fetchStatus, fetchFills, addToast])

  // Collapse every celestial body into one (cancels all TPs, places one combined TP)
  const handleCollapseAll = useCallback(async () => {
    await runRegimeAction({
      lockKey: 'collapse-all',
      runLocked,
      request: () => post('rollup-all'),
      exchange,
      fetchStatus,
      onSuccess: (data) => {
        addToast({ type: 'success', title: 'Collapse complete', message: data.message || 'Bodies merged' })
        fetchStatus()
        fetchFills()
      },
      onError: (message) => addToast({ type: 'error', title: 'Collapse failed', message }),
      onFinally: () => setCollapseAllConfirm(false),
    })
  }, [runLocked, post, exchange, addToast, fetchStatus, fetchFills])

  // Operator: reset the accumulation cycle to resume buying after the cycle
  // buy-limit paused new entries. Open positions and their TPs are preserved.
  const handleResetCycle = useCallback(async () => {
    await runRegimeAction({
      lockKey: 'reset-cycle',
      runLocked,
      request: () => post('reset-cycle'),
      exchange,
      fetchStatus,
      onSuccess: (data) => {
        addToast({ type: 'success', title: 'Cycle reset', message: data.message || 'Buying re-enabled' })
        fetchStatus()
        fetchFills()
      },
      onError: (message) => addToast({ type: 'error', title: 'Cycle reset failed', message }),
    })
  }, [runLocked, post, exchange, addToast, fetchStatus, fetchFills])
  // Shared post / busy flag / inline error / refresh handling for the TP edit modal's actions.
  const postBodyTpChange = useCallback(async (endpoint, payload) => {
    await runRegimeAction({
      lockKey: 'tp',
      runLocked,
      request: () => post(endpoint, payload),
      exchange,
      clearError: () => setTpError(''),
      fetchStatus,
      onSuccess: (data) => {
        fetchStatus()
        fetchFills()
        setTpEditModal(null)
        // The market had already passed the target, so the sell rests above it: say where.
        if (data.rested) addToast({ type: 'info', title: 'Take-profit placed above the market', message: data.message })
      },
      // Keep the modal open on failure so the operator can retry — the old TP
      // is still resting on the exchange, so silently closing misled them.
      // Surface the failure inline so error context stays next to the dialog controls.
      onError: setTpError,
    })
  }, [runLocked, post, exchange, fetchStatus, fetchFills, setTpEditModal, addToast])
  // Manually set TP target (by % or limit price) for a celestial body
  const handleSetTp = useCallback(async (mode) => {
    if (isLocked('tp') || !tpEditModal) return // synchronous re-entry guard: rapid Enter presses bypass disabled state before re-render
    const value = parseFloat(mode === 'pct' ? tpEditModal.inputValue : tpEditModal.priceValue)
    if (Number.isNaN(value) || value <= 0) return
    if (mode === 'price' && value <= (tpEditModal.avgPrice || 0)) {
      // Mirror the "Set Price" button's disabled guard: never allow a TP at or below avg cost.
      setTpError('Limit price must be above average cost')
      return
    }
    const target = mode === 'pct' ? { tpPct: value } : { limitPrice: value }
    const payload = { bodyId: tpEditModal.bodyId, ...target, ...(tpEditModal.sellNow ? { sellNow: true } : {}) }
    await postBodyTpChange('set-body-tp', payload)
  }, [isLocked, tpEditModal, postBodyTpChange])

  // Hand a manually targeted body's sell back to the engine's automatic target.
  const handleClearManualTp = useCallback(async () => {
    if (isLocked('tp') || !tpEditModal) return
    await postBodyTpChange('clear-body-tp', { bodyId: tpEditModal.bodyId })
  }, [isLocked, tpEditModal, postBodyTpChange])

  // Split one TP into two at the chosen line: the cheaper buys get their own TP.
  const handleSplitTp = useCallback(async (movedOrderIds) => {
    if (isLocked('split-tp') || !splitTp) return
    await runRegimeAction({
      lockKey: 'split-tp',
      runLocked,
      request: () => post('split-body', { bodyId: splitTp.bodyId, movedOrderIds }),
      exchange,
      clearError: () => setSplitTpError(''),
      fetchStatus,
      onSuccess: (data) => {
        // A saved split can still have a half whose sell failed to place.
        addToast(data.tpPending
          ? { type: 'warning', title: 'TP split, a sell is pending', message: data.message || 'Split saved; a sell order is pending reconciliation' }
          : { type: 'success', title: 'TP split', message: data.message || 'Split into two TPs' })
        fetchStatus()
        fetchFills()
        setSplitTp(null)
      },
      onError: setSplitTpError,
    })
  }, [isLocked, runLocked, splitTp, post, exchange, addToast, fetchStatus, fetchFills, setSplitTp])

  const handleCancelLadder = useCallback(() => {
    setCancelLadderConfirm(true)
  }, [])

  const handleExecuteCancelLadder = useCallback(async () => {
    await runRegimeAction({
      lockKey: 'cancel-ladder',
      runLocked,
      request: () => post('cancel-ladder'),
      exchange,
      fetchStatus,
      onSuccess: (data) => {
        addToast({ type: 'success', title: 'Ladder Cancelled', message: data.message })
        fetchStatus()
        fetchConfig()
      },
      onError: (message) => addToast({ type: 'error', title: 'Cancel ladder failed', message }),
      onFinally: () => setCancelLadderConfirm(false),
    })
  }, [runLocked, post, exchange, addToast, fetchStatus, fetchConfig])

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
