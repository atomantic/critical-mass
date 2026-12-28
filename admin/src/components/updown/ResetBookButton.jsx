import { useState } from 'react'
import Button from '../ui/Button'
import ConfirmDialog from '../ui/ConfirmDialog'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatUsd } from '../../utils/format.mjs'

/**
 * Archives one UpDown paper book (`main`, `shadow`, `swing` or `perp`) and starts it empty, in
 * place and without a gateway restart. Behind a confirmation that names the book and its P&L.
 * `onReset` runs after the server has archived, so the owner can reload its data.
 */
export default function ResetBookButton({ book, name, pnl, onReset }) {
  const [open, setOpen] = useState(false)
  const { isBusy, runLocked } = useMutationLocks()
  const busy = isBusy('reset')
  const [error, setError] = useState('')

  const confirm = () => runLocked('reset', async () => {
    setError('')
    try {
      const res = await apiPost('/api/updown/paper/reset', { book })
      if (!res?.ok) {
        setError(describeMutationFailure(res, 'Could not reset the book'))
        return
      }
      setOpen(false)
      onReset?.()
    } catch (err) {
      setError(err?.message || 'Could not reset the book')
    }
  })
  const close = () => {
    setOpen(false)
    setError('')
  }

  return (
    <>
      <Button onClick={() => setOpen(true)} variant="caution" size="compact" touchTarget="always">Reset book</Button>
      {open && (
        <ConfirmDialog
          id={`reset-${book}-book`}
          title={`Reset the ${name} paper book?`}
          description={`The ${name} paper book (${pnl == null ? 'no P&L yet' : `${formatUsd(pnl, { signed: true })} P&L`}) is archived with its open position, then starts empty. Paper only: no orders are placed.`}
          confirmLabel="Reset book"
          busyLabel="Resetting…"
          onConfirm={confirm}
          onClose={close}
          busy={busy}
          error={error}
        />
      )}
    </>
  )
}
