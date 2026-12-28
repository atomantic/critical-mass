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
import { parseStrictNumber, validateFields } from '../../utils/formValidation.mjs'
import { pad2 } from '../../utils/format.mjs'

const CONTRACT_RULES = {
  expiry: { type: 'datetime', required: false },
  target: { type: 'number', min: 0, exclusiveMin: true, required: false },
  stop: { type: 'number', min: 0, exclusiveMin: true, required: false },
  range: { type: 'number', min: 1, integer: true, required: false },
}

function toDateTimeLocal(value) {
  if (value == null || value === '') return ''
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return String(value)
  const base = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return d.getSeconds() ? `${base}:${pad2(d.getSeconds())}` : base
}

function toExpiryPayload(value) {
  if (!value || !String(value).trim()) return ''
  const d = new Date(value)
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(value)
}

function normalizeContract(c) {
  if (!c) return null
  let expiry = ''
  if (typeof c.expiry === 'number' && c.expiry > 0) {
    expiry = toDateTimeLocal(c.expiry)
  } else if (c.expiry) {
    expiry = toDateTimeLocal(c.expiry)
  }
  const dir = c.direction || ''
  const direction = dir ? dir.charAt(0).toUpperCase() + dir.slice(1).toLowerCase() : 'Up'
  const parseNumStr = (val) => {
    if (val == null || val === '') return ''
    const num = parseStrictNumber(val)
    return num !== null ? num.toString() : val.toString()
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
      return !Number.isNaN(num) ? num : val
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
  const [touched, setTouched] = useState(() => new Set())
  const [attemptedSave, setAttemptedSave] = useState(false)
  // A half-filled native date-time reports an empty value, which would otherwise
  // save as "no expiry".
  const [expiryIncomplete, setExpiryIncomplete] = useState(false)
  // Set when a screenshot showed an expiry that could not be read. The blank it
  // leaves must not save as "no expiry" until the operator edits or discards.
  const [expiryUnread, setExpiryUnread] = useState(false)
  const expiryRef = useRef(null)
  const checkExpiry = (unread = expiryUnread) => {
    const incomplete = unread || Boolean(expiryRef.current?.validity?.badInput)
    setExpiryIncomplete(incomplete)
    return incomplete
  }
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
  const allErrors = validateFields(draft, CONTRACT_RULES)
  const visibleErrors = Object.fromEntries(
    Object.entries(allErrors).filter(([key]) => attemptedSave || touched.has(key)),
  )
  if (expiryIncomplete && !expiry) {
    visibleErrors.expiry = expiryUnread
      ? "The screenshot's expiry could not be read. Enter it, or discard the changes."
      : 'Enter a complete date and time, or clear the field.'
  }
  const hasVisibleErrors = Object.keys(visibleErrors).length > 0
  const markTouched = key => {
    setTouched(prev => (prev.has(key) ? prev : new Set(prev).add(key)))
  }
  const editField = (key, value) => {
    if (draft[key] !== value) clearConfirmation()
    setField(key, value)
    setTouched(prev => {
      if (!prev.has(key)) return prev
      if (validateFields({ ...draft, [key]: value }, CONTRACT_RULES)[key]) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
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
    const errors = validateFields(contract, CONTRACT_RULES)
    if (Object.keys(errors).length) {
      setAttemptedSave(true)
      throw new Error('Fix the highlighted fields before saving.')
    }
    const targetNum = extracted?.target ?? parseStrictNumber(contract.target)
    const stopNum = extracted?.stop ?? parseStrictNumber(contract.stop)
    const rangeNum = extracted?.range ?? parseStrictNumber(contract.range)
    const result = await apiPut('/api/updown/contract', {
      expiry: toExpiryPayload(contract.expiry),
      target: targetNum,
      stop: stopNum,
      range: rangeNum,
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
    setAttemptedSave(false)
    setTouched(new Set())
    setSavedContract(contract)
    return contract
  }

  const handleSave = () => {
    setAttemptedSave(true)
    if (checkExpiry() || Object.keys(allErrors).length) return false
    return submit()
  }

  const applyScreenshot = (extracted) => {
    if (getDraftState().saving) return false
    const screenType = extracted.screenType || 'select'
    const hasContractData = extracted.target != null || extracted.stop != null || extracted.range != null || Boolean(extracted.expiryISO)
    if (screenType === 'select' || screenType === 'order' || hasContractData) {
      // The screenshot shows an expiry but it could not be read. Saving would
      // keep the old expiry under the new target and stop, so leave it blank.
      const expiryUnreadable = !extracted.expiryISO && Boolean(extracted.expiresIn || extracted.expiresOn)
      const buildNext = current => ({
        expiry: extracted.expiryISO ? toDateTimeLocal(extracted.expiryISO) : expiryUnreadable ? '' : current.expiry,
        target: extracted.target?.toString() ?? current.target,
        stop: extracted.stop?.toString() ?? current.stop,
        range: extracted.range?.toString() ?? current.range,
        direction: extracted.direction
          ? extracted.direction.charAt(0).toUpperCase() + extracted.direction.slice(1).toLowerCase()
          : current.direction,
      })
      const candidate = buildNext(getDraftState().draft)
      if (extracted.expiryISO) setExpiryUnread(false)
      if (expiryUnreadable) setExpiryUnread(true)
      const expiryBlocked = !extracted.expiryISO && checkExpiry(expiryUnreadable || expiryUnread)
      if (expiryBlocked || Object.keys(validateFields(candidate, CONTRACT_RULES)).length) {
        for (const [key, value] of Object.entries(candidate)) setField(key, value)
        setAttemptedSave(true)
        return false
      }
      // Stage the extracted fields and take the same write lock as Save Contract.
      // A rejected write leaves these fields available for a manual retry.
      return submit({
        context: extracted,
        edit: buildNext,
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
        <FormInput label="Expiry" type="datetime-local" step="1" value={expiry}
          ref={expiryRef}
          error={visibleErrors.expiry}
          onChange={value => { setExpiryUnread(false); editField('expiry', value); if (expiryIncomplete) checkExpiry(false) }}
          onBlur={() => { markTouched('expiry'); checkExpiry() }} />

        <div className="grid grid-cols-2 gap-3">
          <FormInput label="Target Price ($)" type="text" inputMode="decimal" value={target} placeholder="Enter target price"
            error={visibleErrors.target}
            onChange={value => editField('target', value)}
            onBlur={() => markTouched('target')} />
          <FormInput label="Stop Price ($)" type="text" inputMode="decimal" value={stop} placeholder="Enter stop price"
            error={visibleErrors.stop}
            onChange={value => editField('stop', value)}
            onBlur={() => markTouched('stop')} />
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
          <FormSelect label="Range" value={range} error={visibleErrors.range}
            onChange={value => editField('range', value)}
            onBlur={() => markTouched('range')}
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
          saveDisabled={hasVisibleErrors}
          onSave={handleSave}
          onDiscard={() => { reset(); clearConfirmation(); setSaveError(''); setAttemptedSave(false); setTouched(new Set()); setExpiryUnread(false); setExpiryIncomplete(false) }}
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
