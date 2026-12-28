import { useState } from 'react'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { FormInput } from '../ui/FormControls'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { apiPut, apiDelete, formatMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { formatSpread, formatUsd } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'

// The operator's own contract, typed in from the app, with the Up dip exit rule
// applied to it. Advice only; saving or clearing here places no order.

const ACTION_STYLE = {
  EXIT: 'text-amber-300 border-amber-700 bg-amber-900/30',
  CHECK_APP: 'text-red-300 border-red-700 bg-red-900/30',
  HOLD: 'text-blue-300 border-blue-700 bg-blue-900/30',
}
const ACTION_LABELS = {
  EXIT: 'Exit position',
  CHECK_APP: 'Check app',
  HOLD: 'Hold position',
  STALE: 'Waiting for fresh data',
}
const k = (v) => `${(v / 1000).toFixed(1)}k`

export default function UpDipHeld({ held, contract, onChange, disabled }) {
  const [form, setForm] = useState({ contracts: '1', cost: '' })
  const floor = Number(contract?.stop)
  const ceiling = Number(contract?.target)
  const range = Number(contract?.range)
  const expiry = Date.parse(contract?.expiry)
  const canTrack = contract?.direction === 'Up' && floor > 0 && [500, 2000].includes(range) &&
    ceiling - floor === range && expiry > Date.now()
  const { isBusy, runLocked } = useMutationLocks()
  const busy = isBusy('held')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const field = (name) => ({ value: form[name], onChange: (v) => setForm(f => ({ ...f, [name]: v })) })

  const mutate = (request, fallback, done) => runLocked('held', async () => {
    setError('')
    setNotice('')
    try {
      const res = await request()
      if (!res.ok) throw new Error(formatMutationFailure(res, fallback))
      setNotice(done)
      onChange()
    } catch (err) {
      setError(formatOperatorErrorText(err?.message || fallback))
    }
  })
  const save = () => mutate(() => apiPut('/api/updown/up-dip/held', {
    floor, ceiling, expiry, contracts: Number(form.contracts), cost: Number(form.cost),
  }), 'Failed to save contract', 'Contract tracked')
  const clear = () => mutate(() => apiDelete('/api/updown/up-dip/held'), 'Failed to clear contract', 'Contract cleared')

  return (
    <div className="bg-gray-900/50 border border-gray-700 rounded-sm px-2 py-1.5 mt-3 text-xs">
      <div className="text-gray-400 text-2xs mb-1">Your contract</div>
      <div role="status" className="text-gray-200 text-2xs mb-1">{notice}</div>
      {error && <StatusAlert tone="error" variant="inline" className="mb-1">{error}</StatusAlert>}
      {held ? (
        <div data-testid="up-dip-held">
          <div className={`border rounded-sm px-2 py-1 mb-1 ${ACTION_STYLE[held.decision.action] || 'text-gray-300 border-gray-600'}`}>
            <div className="flex justify-between">
              <span className="font-semibold">{ACTION_LABELS[held.decision.action] || held.decision.action.replace('_', ' ')}</span>
              <span className={`font-mono ${pnlColorClass(held.pnl)}`}>{formatUsd(held.pnl, { signed: true })}</span>
            </div>
            {held.decision.reasons?.[0] && <div className="text-2xs text-gray-300">{held.decision.reasons[0]}</div>}
            {held.halfSpread > 0 && held.pnlBeforeSpread != null && <div className="text-2xs text-gray-400">{formatUsd(held.pnlBeforeSpread, { signed: true })} before the {formatSpread(held.halfSpread)} spread</div>}
          </div>
          <div className="flex justify-between items-center">
            <span className="text-2xs text-gray-400">Up {k(held.contract.floor)}–{k(held.contract.ceiling)} ×{held.contracts} · cost {formatUsd(held.cost)} · exp {held.contract.expiryDate}</span>
            <Button onClick={clear} disabled={busy} variant="soft-danger" size="sm">Clear</Button>
          </div>
        </div>
      ) : canTrack ? (
        <div className="grid grid-cols-2 gap-1.5">
          <FormInput label="Contracts" type="number" rawNumber min="1" step="1" {...field('contracts')} />
          <FormInput label="Total cost (with fees)" type="number" rawNumber {...field('cost')} />
          <Button onClick={save} disabled={busy || disabled || !(Number(form.cost) > 0) || !Number.isInteger(Number(form.contracts)) || Number(form.contracts) < 1} variant="primary" size="sm" className="col-span-2">Track for Up Dip exit advice</Button>
        </div>
      ) : (
        <div className="text-gray-400">Save a current Up contract with a stop and target matching its range to track it here.</div>
      )}
    </div>
  )
}
