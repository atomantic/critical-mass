import { useId } from 'react'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { scrubOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import Button from './Button'
import ModalDialog from './ModalDialog'
import TechnicalDetails from './TechnicalDetails'

// Shared confirmation dialog: title / description / extra body / Cancel / Confirm
// on the native-<dialog> ModalDialog. Controlled: the owner of the action keeps
// the pending (`busy`) and failure (`error`) state, and the dialog is mounted
// only while open (ModalDialog's mount-once contract).
//
// - `busy` disables Cancel, marks Confirm busy (it keeps focus and ignores
//   activation), swaps the Confirm label for `busyLabel`,
//   and makes Escape / backdrop dismissal a no-op (`dismissible={!busy}`).
// - Cancel is the initial focus target; put inputs in `children` only when the
//   default focus on Cancel is still right (a dialog that must focus an input
//   is bespoke, like the TP editor).
// - `extraActions` renders after Confirm (e.g. a guarded "force" action).
// - `variant` picks the Confirm colour: `danger` is the destructive red,
//   `default` the primary blue. `confirmVariant` names any other Button variant
//   (warning, caution, success, purple) for flows that keep a distinct tone.
const VARIANT_BUTTON = { danger: 'destructive', default: 'primary' }

export default function ConfirmDialog({
  id,
  title,
  description,
  children,
  confirmLabel,
  busyLabel,
  cancelLabel = 'Cancel',
  onConfirm,
  onClose,
  variant = 'danger',
  confirmVariant,
  cancelVariant = 'cancel',
  busy = false,
  confirmDisabled = false,
  error = '',
  technicalDetail = '',
  touchTarget,
  titleAs: Title = 'h3',
  titleClassName = 'text-white text-lg font-medium mb-3',
  descriptionClassName = 'text-gray-300 text-sm mb-4',
  actionsClassName = 'flex justify-end gap-3',
  errorClassName = '',
  buttonClassName,
  maxWidthClassName,
  extraActions,
}) {
  const autoId = useId()
  const base = id ?? autoId
  const titleId = `${base}-title`
  const descriptionId = `${base}-description`
  const { isBusy, runLocked } = useMutationLocks()
  const isConfirming = busy || isBusy('confirm')
  const safeError = scrubOperatorErrorText(error)
  const scrubbedDetail = scrubOperatorErrorText(technicalDetail)
  const trimmedDetail = scrubbedDetail && scrubbedDetail !== safeError ? scrubbedDetail : ''
  const handleConfirm = () => {
    if (busy || confirmDisabled) return
    return runLocked('confirm', () => onConfirm?.())
  }
  return (
    <ModalDialog labelledBy={titleId} describedBy={descriptionId} dismissible={!isConfirming} maxWidthClassName={maxWidthClassName} onClose={onClose}>
      <Title id={titleId} className={titleClassName}>{title}</Title>
      <div id={descriptionId} className={descriptionClassName}>{description}</div>
      {children}
      {safeError && (
        <div
          className={['mt-4 bg-red-950/50 border border-red-900/70 rounded-lg overflow-hidden', errorClassName].filter(Boolean).join(' ')}
        >
          <div className="p-3.5 flex items-start gap-3">
            <svg
              aria-hidden="true"
              className="w-4 h-4 text-red-400 shrink-0 mt-0.5"
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z"
              />
            </svg>
            <p role="alert" className="text-xs text-red-200 leading-relaxed wrap-break-word">{safeError}</p>
          </div>
          {trimmedDetail && (
            <TechnicalDetails detail={trimmedDetail} tone="error" resetKey={`${safeError}\0${trimmedDetail}`} />
          )}
        </div>
      )}
      <div className={actionsClassName}>
        <Button variant={cancelVariant} touchTarget={touchTarget} className={buttonClassName} onClick={onClose} disabled={isConfirming} data-dialog-initial-focus>
          {cancelLabel}
        </Button>
        <Button variant={confirmVariant ?? VARIANT_BUTTON[variant] ?? 'destructive'} touchTarget={touchTarget} className={buttonClassName} onClick={handleConfirm} loading={isConfirming} loadingLabel={busyLabel ?? confirmLabel} disabled={confirmDisabled && !isConfirming}>
          {confirmLabel}
        </Button>
        {extraActions}
      </div>
    </ModalDialog>
  )
}
