import { useState, useEffect, useCallback } from 'react'
import { plural } from '../../utils/plural.mjs'
import { apiGet, apiPost } from '../../utils/apiClient'
import { LEGACY_DCA_CHANGED_EVENT } from '../../utils/legacyDca.mjs'

// Shared by Dashboard and the regime dashboard: POST the merge preview and toast on
// failure. Resolves to the preview payload, or null when it failed.
export async function fetchConvertPreview({ exchange, pairQuery, addToast }) {
  try {
    const result = await apiPost(`/api/${exchange}/regime/convert-dca${pairQuery}`, { preview: true, merge: true })
    if (!result.ok) {
      addToast({ type: 'error', title: 'Preview Failed', message: result.error || 'Network error' })
      return null
    }
    return result.data
  } catch (err) {
    addToast({ type: 'error', title: 'Preview Failed', message: err.message || 'Network error' })
    return null
  }
}

export default function useDcaConversion({ exchange, pairQuery, isRunning, addToast, fetchStatus, fetchFills }) {
  const [dcaState, setDcaState] = useState(null)
  const [dcaStateError, setDcaStateError] = useState(null)
  const [dcaStateAttempt, setDcaStateAttempt] = useState(0)
  const retryDcaState = useCallback(() => setDcaStateAttempt(n => n + 1), [])
  const [convertPreview, setConvertPreview] = useState(null)
  const [converting, setConverting] = useState(false)
  const [showConvertConfirm, setShowConvertConfirm] = useState(false)
  // Fetch DCA state when engine is not running (for upgrade button)
  useEffect(() => {
    if (!isRunning) {
      const controller = new AbortController()
      setDcaStateError(null)
      apiGet(`/api/${exchange}/state${pairQuery}`, { signal: controller.signal })
        .then(result => {
          if (!result.ok) throw new Error(result.error || 'Network error')
          setDcaState(result.data)
        })
        .catch(err => {
          if (err.name === 'AbortError') return
          setDcaState(null)
          setDcaStateError(err.message || 'Network error')
        })
      return () => controller.abort()
    } else {
      setDcaState(null)
      setDcaStateError(null)
    }
  }, [exchange, isRunning, pairQuery, dcaStateAttempt])
  // DCA conversion handlers
  const handlePreviewConvert = useCallback(async () => {
    const data = await fetchConvertPreview({ exchange, pairQuery, addToast })
    if (!data) return
    setConvertPreview(data)
    setShowConvertConfirm(true)
  }, [exchange, pairQuery, addToast])

  const handleExecuteConvert = useCallback(async () => {
    // Same verb as the confirmation dialog the operator just accepted.
    const [doneTitle, failedTitle] = convertPreview?.merge
      ? ['DCA Orders Imported', 'Import Failed']
      : ['DCA Orders Upgraded', 'Upgrade Failed']
    setConverting(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/convert-dca${pairQuery}`, {
        preview: false,
        merge: convertPreview?.merge,
      })
      setShowConvertConfirm(false)
      setConvertPreview(null)

      if (!result.ok) {
        addToast({ type: 'error', title: failedTitle, message: result.error || 'Network error' })
        return
      }

      const data = result.data
      addToast({
        type: 'success',
        title: doneTitle,
        message: `${plural(data.summary?.pendingOrders || 0, "position")} imported. ${data.summary?.totalBodies ? `Total bodies: ${data.summary.totalBodies}.` : ''} Before starting the regime engine, cancel any remaining DCA sell orders on the exchange and confirm that they are no longer open.`,
      })
      // Refresh status and fills
      fetchStatus()
      fetchFills()
      setDcaState(null)
      // The app-wide Simple DCA banner re-reads its inventory.
      window.dispatchEvent(new Event(LEGACY_DCA_CHANGED_EVENT))
    } catch (err) {
      setShowConvertConfirm(false)
      setConvertPreview(null)
      addToast({ type: 'error', title: failedTitle, message: err.message || 'Network error' })
    } finally {
      setConverting(false)
    }
  }, [exchange, pairQuery, addToast, fetchStatus, fetchFills, convertPreview?.merge])

  return { dcaState, dcaStateError, retryDcaState, convertPreview, converting, showConvertConfirm, setShowConvertConfirm, handlePreviewConvert, handleExecuteConvert }
}
