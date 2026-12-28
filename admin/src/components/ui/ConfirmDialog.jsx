import { useId } from 'react'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import Button from './Button'
import ModalDialog from './ModalDialog'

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
  touchTarget,
  titleAs: Title = 'h3',
  titleClassName = 'text-white text-lg font-medium mb-3',
  descriptionClassName = 'text-gray-300 text-sm mb-4',
  actionsClassName = 'flex justify-end gap-3',
  errorClassName = 'mt-3 text-red-300',
  buttonClassName,
  extraActions,
}) {
  const autoId = useId()
  const base = id ?? autoId
  const titleId = `${base}-title`
  const descriptionId = `${base}-description`
  const { isBusy, runLocked } = useMutationLocks()
  const isConfirming = busy || isBusy('confirm')
  const handleConfirm = () => {
    if (busy || confirmDisabled) return
    return runLocked('confirm', () => onConfirm?.())
  }
  return (
    <ModalDialog labelledBy={titleId} describedBy={descriptionId} dismissible={!isConfirming} onClose={onClose}>
      <Title id={titleId} className={titleClassName}>{title}</Title>
      <div id={descriptionId} className={descriptionClassName}>{description}</div>
      {children}
      {error && <p role="alert" className={errorClassName}>{error}</p>}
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
