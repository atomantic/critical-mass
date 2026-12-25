import ContractScreenshot from './ContractScreenshot'
import UpDipHeld from './UpDipHeld'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import { FormInput, FormSelect } from '../ui/FormControls'
import SaveBar from '../ui/SaveBar'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { useNotify } from '../useToast'
import { memo, useState, useEffect, useRef, useId } from 'react'
import { FileText } from '../icons'
import { apiPut, describeMutationFailure } from '../../utils/apiClient'

function normalizeContract(c) {
  if (!c) return null
  let expiry = ''
  if (typeof c.expiry === 'number' && c.expiry > 0) {
    expiry = new Date(c.expiry).toISOString()
  } else if (c.expiry) {
    const d = new Date(c.expiry)
    expiry = !isNaN(d.getTime()) ? d.toISOString() : c.expiry.toString()
  }
  const dir = c.direction || ''
  const direction = dir ? dir.charAt(0).toUpperCase() + dir.slice(1).toLowerCase() : 'Up'
  const parseNumStr = (val) => {
    if (val == null || val === '') return ''
    const num = parseFloat(val)
    return !isNaN(num) ? num.toString() : val.toString()
  }
  return {
    expiry,
    target: parseNumStr(c.target),
    stop: parseNumStr(c.stop),
    range: parseNumStr(c.range) || '500',
    direction,
  }
}

function areContractsEqual(a, b) {
  if (!a && !b) return true
  if (!a || !b) return false
  const na = normalizeContract(a)
  const nb = normalizeContract(b)
  return (
    na.expiry === nb.expiry &&
    na.target === nb.target &&
    na.stop === nb.stop &&
    na.range === nb.range &&
    na.direction === nb.direction
  )
}

function contractKey(c) {
  if (!c) return ''
  const norm = normalizeContract(c)
  return `${norm.expiry}-${norm.target}-${norm.stop}-${norm.range}-${norm.direction}`
}

function getContractRevision(c) {
  if (!c || typeof c !== 'object') return null
  for (const prop of ['version', 'revision', 'rev', 'updatedAt', 'timestamp', 'seq']) {
    const val = c[prop]
    if (val != null) {
      const num = Number(val)
      return !isNaN(num) ? num : val
    }
  }
  return null
}

function ContractSetup({ initialContract, held, reloadHeld }) {
  const dropZoneRef = useRef(null)
  const directionId = useId()

  const [savedContract, setSavedContract] = useState(() => normalizeContract(initialContract) || {
    expiry: '', target: '', stop: '', range: '500', direction: 'Up',
  })
  const [recentSave, setRecentSave] = useState(false)
  const [saveError, setSaveError] = useState('')
  const notify = useNotify()
  // The server owns ordering of status snapshots. Keep their revision separate
  // from the draft and remember pre-save values while a legacy server catches up.
  const readback = useRef({
    acceptedKey: contractKey(initialContract),
    observedKey: contractKey(initialContract),
    observedRevision: getContractRevision(initialContract),
    confirmedRevision: getContractRevision(initialContract),
    observedWhileEditing: new Set(),
    staleKeys: new Set(),
  })
  const savedTimer = useRef(null)
  const clearConfirmation = () => {
    clearTimeout(savedTimer.current)
    setRecentSave(false)
  }
  useEffect(() => () => clearTimeout(savedTimer.current), [])

  const { draft, dirty, saving, setField, reset, submit, getDraftState } = useDraftConfig({
    saved: savedContract,
    save: saveContract,
    equals: areContractsEqual,
    allowEditsDuringSave: true,
    feedback(type, message, details) {
      if (type === 'error') {
        setSaveError(message)
        return
      }
      notify(type, message)
      if (!details.dirty) {
        clearTimeout(savedTimer.current)
        setRecentSave(true)
        savedTimer.current = setTimeout(() => setRecentSave(false), 2000)
      }
    },
  })
  const { expiry, target, stop, range, direction } = draft
  const editField = (key, value) => {
    if (draft[key] !== value) clearConfirmation()
    setField(key, value)
  }

  useEffect(() => {
    if (!initialContract) return
    const record = readback.current
    const key = contractKey(initialContract)
    const revision = getContractRevision(initialContract)
    record.observedKey = key
    if (revision != null && (record.observedRevision == null || revision > record.observedRevision)) {
      record.observedRevision = revision
    }
    if (revision != null && record.confirmedRevision != null && revision <= record.confirmedRevision) return
    if (revision == null && record.staleKeys.has(key)) return

    const form = getDraftState()
    if (form.dirty || form.saving) record.observedWhileEditing.add(key)
    if (form.saving) return
    if (revision != null) record.confirmedRevision = revision
    if (!form.dirty || revision != null) record.staleKeys.clear()
    if (record.acceptedKey !== key) {
      record.acceptedKey = key
      setSavedContract(normalizeContract(initialContract))
    }
  }, [initialContract, getDraftState])

  async function saveContract(contract, _baseline, extracted) {
    clearConfirmation()
    setSaveError('')
    const result = await apiPut('/api/updown/contract', {
      expiry: contract.expiry,
      target: extracted?.target ?? parseFloat(contract.target),
      stop: extracted?.stop ?? parseFloat(contract.stop),
      range: extracted?.range ?? parseInt(contract.range, 10),
      direction: contract.direction.toLowerCase(),
    })
    if (!result.ok) throw new Error(describeMutationFailure(result, 'Failed to save contract'))

    const record = readback.current
    const nextKey = contractKey(contract)
    record.staleKeys = new Set([
      record.acceptedKey, record.observedKey, ...record.observedWhileEditing, ...record.staleKeys,
    ].filter(key => key && key !== nextKey))
    record.observedWhileEditing.clear()
    record.confirmedRevision = getContractRevision(result.data?.contract) ??
      getContractRevision(result.data) ?? record.observedRevision
    record.acceptedKey = nextKey
    setSavedContract(contract)
    return contract
  }

  const applyScreenshot = (extracted) => {
    if (getDraftState().saving) return false
    const screenType = extracted.screenType || 'select'
    const hasContractData = extracted.target != null || extracted.stop != null || extracted.range != null || Boolean(extracted.expiryISO)
    if (screenType === 'select' || screenType === 'order' || hasContractData) {
      // Stage the extracted fields and take the same write lock as Save Contract.
      // A rejected write leaves these fields available for a manual retry.
      return submit({
        context: extracted,
        edit: current => ({
          expiry: extracted.expiryISO || current.expiry,
          target: extracted.target?.toString() ?? current.target,
          stop: extracted.stop?.toString() ?? current.stop,
          range: extracted.range?.toString() ?? current.range,
          direction: extracted.direction
            ? extracted.direction.charAt(0).toUpperCase() + extracted.direction.slice(1).toLowerCase()
            : current.direction,
        }),
      })
    }
    return true
  }

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700" ref={dropZoneRef} tabIndex={-1}>
      <div className="flex items-center gap-2 mb-3">
        <FileText size={16} className="text-blue-400" />
        <h2 className="text-sm font-semibold">Contract Setup</h2>
      </div>

      <ContractScreenshot rootRef={dropZoneRef} saving={saving} onApply={applyScreenshot} />

      <div className="border-t border-gray-700 pt-3 space-y-3">
        <FormInput label="Expiry (ISO / date-time)" value={expiry} placeholder="2026-02-21T00:00:00Z"
          onChange={value => editField('expiry', value)} />

        <div className="grid grid-cols-2 gap-3">
          <FormInput label="Target Price ($)" type="number" rawNumber value={target} placeholder="100000"
            onChange={value => editField('target', value)} />
          <FormInput label="Stop Price ($)" type="number" rawNumber value={stop} placeholder="95000"
            onChange={value => editField('stop', value)} />
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <FormSelect label="Range" value={range} onChange={value => editField('range', value)}
            options={[{ value: '500', label: '$500' }, { value: '2000', label: '$2,000' }]} />
          <div>
            <span id={directionId} className="text-xs text-gray-400 block mb-1">Direction</span>
            <div role="group" aria-labelledby={directionId} className="flex gap-2">
              <Button
                onClick={() => editField('direction', 'Up')}
                aria-pressed={direction === 'Up'}
                variant={direction === 'Up' ? 'success' : 'secondary'} size="compact" className="flex-1 font-medium"
              >
                Up
              </Button>
              <Button
                onClick={() => editField('direction', 'Down')}
                aria-pressed={direction === 'Down'}
                variant={direction === 'Down' ? 'destructive' : 'secondary'} size="compact" className="flex-1 font-medium"
              >
                Down
              </Button>
            </div>
          </div>
        </div>

        <SaveBar
          dirty={dirty}
          saving={saving}
          onSave={submit}
          onDiscard={() => { reset(); clearConfirmation(); setSaveError('') }}
          saveLabel={recentSave && !dirty ? 'Saved' : 'Save Contract'}
          saveWhenClean
        />
        <div role="status" aria-live="polite" className="sr-only">{recentSave && !dirty ? 'Contract saved' : ''}</div>
        {saveError && <StatusAlert tone="error" variant="inline" className="text-xs">{saveError}</StatusAlert>}
      </div>
      {held !== undefined && (
        <UpDipHeld held={held} contract={savedContract} onChange={reloadHeld} disabled={dirty || saving} />
      )}
    </div>
  )
}

export default memo(ContractSetup)
