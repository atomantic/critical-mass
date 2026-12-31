import { useRef, useState } from 'react'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import ConfirmDialog from './ConfirmDialog'

const FALLBACK_ERROR = 'Unable to complete this action. Please try again.'

// ConfirmDialog plus the pending / error state of a single async confirm:
// runs onConfirm, closes on success, and keeps the dialog open with the
// failure message otherwise.
export default function DestructiveConfirmation({
  id,
  title,
  children,
  confirmLabel,
  cancelLabel = 'Cancel',
  busyLabel = 'Working...',
  onConfirm,
  onClose,
}) {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [technicalDetail, setTechnicalDetail] = useState('')
  const confirm = async () => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    setTechnicalDetail('')
    try {
      await onConfirm()
      onClose()
    } catch (err) {
      const rawMessage = typeof err?.message === 'string' ? err.message.trim() : ''
      const formatted = formatOperatorErrorText(rawMessage) || FALLBACK_ERROR
      const explicitDetail = typeof err?.technicalDetail === 'string' ? err.technicalDetail.trim() : ''
      const detail = explicitDetail && explicitDetail !== formatted
        ? explicitDetail
        : (rawMessage && rawMessage !== formatted ? rawMessage : '')
      setError(formatted)
      setTechnicalDetail(detail)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return (
    <ConfirmDialog
      id={id}
      title={title}
      description={children}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      busyLabel={busyLabel}
      onConfirm={confirm}
      onClose={onClose}
      busy={busy}
      error={error}
      technicalDetail={technicalDetail}
      cancelVariant="secondary"
      touchTarget="always"
      titleAs="h2"
      titleClassName="text-lg font-semibold text-white"
      descriptionClassName="mt-3 text-sm text-gray-300"
      actionsClassName="mt-5 flex justify-end gap-3"
    />
  )
}
