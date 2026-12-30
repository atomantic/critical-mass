import { useState } from 'react'
import Button from '../ui/Button'
import ConfirmDialog from '../ui/ConfirmDialog'
import StatusAlert from '../ui/StatusAlert'
import { FormInput } from '../ui/FormControls'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorAction, formatOperatorErrorText, formatOperatorReason } from '../../utils/formatOperatorError.mjs'
import { formatSpread, formatUsd } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'

// The operator's own contract, typed in from the app, with the Up dip exit rule
// applied to it. Advice only; saving or clearing here places no order.

const ACTION_STYLE = {
  EXIT: 'text-amber-300 border-amber-700 bg-amber-900/30',
  CHECK_APP: 'text-red-300 border-red-700 bg-red-900/30',
  HOLD: 'text-blue-300 border-blue-700 bg-blue-900/30',
}
const k = (v) => `${(v / 1000).toFixed(1)}k`
const HELD_CHANGED_ERROR = 'The tracked contract changed while this dialog was open. Close and review before clearing.'
const validateUpDipForm = (form) => {
  const errors = {}
  const contracts = Number(form.contracts)
  if (!String(form.contracts).trim() || !Number.isInteger(contracts) || contracts < 1) {
    errors.contracts = 'Enter a whole number of at least 1'
  }
  const cost = Number(form.cost)
  if (!String(form.cost).trim() || !Number.isFinite(cost) || cost <= 0) {
    errors.cost = 'Enter a positive cost'
  }
  return errors
}
const heldIdentityKey = (item) => {
  if (!item) return null
  return [
    item.openedAt ?? '',
    item.contract?.floor ?? '',
    item.contract?.ceiling ?? '',
    item.contract?.expiry ?? item.contract?.expiryDate ?? '',
    item.contracts ?? '',
    item.cost ?? '',
  ].join('|')
}

export default function UpDipHeld({ held, contract, onChange, disabled }) {
  const [form, setForm] = useState({ contracts: '1', cost: '' })
  const floor = Number(contract?.stop)
  const ceiling = Number(contract?.target)
  const range = Number(contract?.range)
  const expiry = Date.parse(contract?.expiry)
  const canTrack = contract?.direction === 'Up' && floor > 0 && [500, 2000].includes(range) &&
    ceiling - floor === range && expiry > Date.now()
  const { hasLock, isBusy, runLocked } = useMutationLocks()
  const saving = isBusy('save')
  const clearing = isBusy('clear')
  const busy = saving || clearing
  const [error, setError] = useState('')
  const [clearError, setClearError] = useState('')
  const [pendingClearHeld, setPendingClearHeld] = useState(null)
  const [notice, setNotice] = useState('')
  const [touched, setTouched] = useState({ contracts: false, cost: false })
  const [submitted, setSubmitted] = useState(false)
  const heldChanged = Boolean(pendingClearHeld && !clearing && heldIdentityKey(held) !== heldIdentityKey(pendingClearHeld))
  const validationErrors = validateUpDipForm(form)
  const field = (name) => ({
    value: form[name],
    onChange: (v) => setForm(f => ({ ...f, [name]: v })),
    onBlur: () => setTouched(prev => (prev[name] ? prev : { ...prev, [name]: true })),
    error: (submitted || touched[name]) ? validationErrors[name] : undefined,
    errorRole: 'alert',
  })

  const save = () => {
    setSubmitted(true)
    if (Object.keys(validationErrors).length > 0) return
    if (hasLock()) return
    return runLocked('save', async () => {
      setError('')
      setNotice('')
      try {
        const res = await apiPut('/api/updown/up-dip/held', {
          floor, ceiling, expiry, contracts: Number(form.contracts), cost: Number(form.cost),
        })
        if (!res?.ok) throw new Error(describeMutationFailure(res, 'Failed to save contract'))
        setSubmitted(false)
        setTouched({ contracts: false, cost: false })
        setNotice('Contract tracked')
        onChange()
      } catch (err) {
        setError(formatOperatorErrorText(err?.message) || 'Failed to save contract')
      }
    })
  }
  const clear = () => {
    const target = pendingClearHeld
    if (hasLock() || !target) return
    if (heldIdentityKey(held) !== heldIdentityKey(target)) {
      setClearError(HELD_CHANGED_ERROR)
      return
    }
    return runLocked('clear', async () => {
      setClearError('')
      setError('')
      setNotice('')
      try {
        const query = target.openedAt != null ? `?openedAt=${encodeURIComponent(String(target.openedAt))}` : ''
        const res = await apiDelete(`/api/updown/up-dip/held${query}`)
        if (!res?.ok) throw new Error(describeMutationFailure(res, 'Failed to clear contract'))
        setPendingClearHeld(null)
        setNotice('Contract cleared')
        onChange()
      } catch (err) {
        setClearError(formatOperatorErrorText(err?.message) || 'Failed to clear contract')
      }
    })
  }

  return (
    <div className="bg-gray-900/50 border border-gray-700 rounded-sm px-2 py-1.5 mt-3 text-xs">
      <div className="text-gray-400 text-2xs mb-1">Your contract</div>
      <div role="status" className={notice ? 'text-gray-200 text-2xs mb-1' : 'sr-only'}>{notice}</div>
      {error && <StatusAlert tone="error" variant="inline" className="mb-1">{error}</StatusAlert>}
      {held ? (
        <div data-testid="up-dip-held">
          <div className={`border rounded-sm px-2 py-1 mb-1 ${ACTION_STYLE[held.decision.action] || 'text-gray-300 border-gray-600'}`}>
            <div className="flex justify-between">
              <span className="font-semibold">{formatOperatorAction(held.decision.action)}</span>
              <span className={`font-mono ${pnlColorClass(held.pnl)}`}>{formatUsd(held.pnl, { signed: true })}</span>
            </div>
            {held.decision.reasons?.[0] && <div className="text-2xs text-gray-300">{formatOperatorReason(held.decision.reasons[0])}</div>}
            {held.halfSpread > 0 && held.pnlBeforeSpread != null && <div className="text-2xs text-gray-400">{formatUsd(held.pnlBeforeSpread, { signed: true })} before the {formatSpread(held.halfSpread)} spread</div>}
          </div>
          <div className="flex justify-between items-center">
            <span className="text-2xs text-gray-400">Up {k(held.contract.floor)}–{k(held.contract.ceiling)} ×{held.contracts} · cost {formatUsd(held.cost)} · exp {held.contract.expiryDate}</span>
            <Button onClick={() => { setClearError(''); setPendingClearHeld(held) }} disabled={busy} variant="soft-danger" size="sm">Clear</Button>
          </div>
        </div>
      ) : canTrack ? (
        <div className="grid grid-cols-2 gap-1.5">
          <FormInput label="Contracts" type="number" rawNumber min="1" step="1" {...field('contracts')} />
          <FormInput label="Total cost (with fees)" type="number" rawNumber {...field('cost')} />
          <Button onClick={save} loading={saving} loadingLabel="Tracking..." disabled={clearing || disabled} variant="primary" size="sm" className="col-span-2">Track for Up Dip exit advice</Button>
        </div>
      ) : (
        <div className="text-gray-400">Save a current Up contract with a stop and target matching its range to track it here.</div>
      )}
      {pendingClearHeld && (
        <ConfirmDialog
          id="clear-tracked-contract"
          title="Clear tracked contract?"
          description={`Removes Up ${k(pendingClearHeld.contract.floor)}–${k(pendingClearHeld.contract.ceiling)} ×${pendingClearHeld.contracts} (cost ${formatUsd(pendingClearHeld.cost)}, exp ${pendingClearHeld.contract.expiryDate}) from Up Dip exit advice. Advice only: no orders are placed.`}
          confirmLabel="Clear contract"
          busyLabel="Clearing..."
          onConfirm={clear}
          onClose={() => { setPendingClearHeld(null); setClearError('') }}
          busy={clearing}
          confirmDisabled={heldChanged}
          error={heldChanged ? HELD_CHANGED_ERROR : clearError}
        />
      )}
    </div>
  )
}
