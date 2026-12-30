import { useState, useCallback } from 'react'
import { plural } from '../../utils/plural.mjs'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { LEGACY_DCA_CHANGED_EVENT } from '../../utils/legacyDca.mjs'

// POST the merge preview and toast on failure. Resolves to the preview payload,
// or null when it failed.
async function fetchConvertPreview({ exchange, pairQuery, addToast }) {
  try {
    const result = await apiPost(`/api/${exchange}/regime/convert-dca${pairQuery}`, { preview: true, merge: true })
    if (!result.ok) {
      addToast({ type: 'error', title: 'Preview Failed', message: describeMutationFailure(result, 'Network error', { exchange }) })
      return null
    }
    return result.data
  } catch (err) {
    addToast({ type: 'error', title: 'Preview Failed', message: formatOperatorErrorText(err?.message || 'Network error', { exchange }) })
    return null
  }
}

export default function useDcaConversion({ exchange, pairQuery, status, isRunning, addToast, fetchStatus, fetchFills }) {
  // Read only once the status says the engine is stopped (for the upgrade button).
  // isRunning is falsy until the first status arrives, so wait for it.
  const { data, error, reload: retryDcaState, setData: setDcaState } = useOwnedResource(
    `/api/${exchange}/state${pairQuery}`,
    { enabled: status != null && !isRunning, errorMessage: 'Network error' },
  )
  const dcaState = isRunning ? null : data
  const dcaStateError = isRunning ? null : (error ? formatOperatorErrorText(error, { exchange }) : null)
  const [convertPreview, setConvertPreview] = useState(null)
  const [converting, setConverting] = useState(false)
  const [showConvertConfirm, setShowConvertConfirm] = useState(false)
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
        addToast({ type: 'error', title: failedTitle, message: describeMutationFailure(result, 'Network error', { exchange }) })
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
      addToast({ type: 'error', title: failedTitle, message: formatOperatorErrorText(err?.message || 'Network error', { exchange }) })
    } finally {
      setConverting(false)
    }
  }, [exchange, pairQuery, addToast, fetchStatus, fetchFills, setDcaState, convertPreview?.merge])

  return { dcaState, dcaStateError, retryDcaState, convertPreview, converting, showConvertConfirm, setShowConvertConfirm, handlePreviewConvert, handleExecuteConvert }
}
