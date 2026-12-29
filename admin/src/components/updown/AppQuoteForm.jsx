import { useEffect, useRef, useState } from 'react'
import Button from '../ui/Button'
import CollapsibleSection from '../ui/CollapsibleSection'
import ConfirmDialog from '../ui/ConfirmDialog'
import StatusAlert from '../ui/StatusAlert'
import { FormInput, FormSelect } from '../ui/FormControls'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { useUnsavedChanges } from '../../lib/routerContext'
import { apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { parseStrictNumber, validateNumericField } from '../../utils/formValidation.mjs'
import { formatSpread } from '../../utils/format.mjs'
import { APP_QUOTES_URL as URL, recordAppQuote as send } from './app-quote-api'

// Quotes the operator confirms from the Crypto.com app. They set the spread and the
// listed contracts, so nothing is recorded without a click.

const localMs = (value) => (value ? new Date(value).getTime() : undefined)

/**
 * Shows the spread for the quote read from an Up select screenshot. Recording it is the
 * parent's job: `onDraft` gets the body to record once the app accepts it, or null.
 */
export function ScreenshotQuote({ extracted, onDraft, locked = false }) {
  const [captured, setCaptured] = useState('')
  const [quote, setQuote] = useState(null)
  const [error, setError] = useState('')
  // The countdown in the screenshot was read as if it were taken now.
  const readAt = useRef(Date.now())

  const build = () => {
    const capturedAt = localMs(captured)
    const age = capturedAt ? readAt.current - capturedAt : 0
    return {
      source: 'screenshot', direction: extracted.direction, range: extracted.range, shown: extracted.currentPrice,
      up: extracted.upPrice, down: extracted.downPrice, floor: extracted.stop, ceiling: extracted.target, maxLoss: extracted.maxLoss,
      ...(extracted.expiryMs ? { expiry: extracted.expiryMs - age } : {}),
      ...(capturedAt ? { capturedAt } : {}),
    }
  }

  useEffect(() => {
    let active = true
    const body = build()
    setQuote(null)
    setError('')
    onDraft?.(null)
    send({ preview: true, ...body })
      .then((q) => { if (active) { setQuote(q); onDraft?.(body) } })
      .catch((err) => { if (active) setError(formatOperatorErrorText(err?.message)) })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- build reads only these two
  }, [extracted, captured])

  return (
    <div className="border-t border-gray-700 pt-2 space-y-1.5 text-xs">
      {error && <StatusAlert tone="error" variant="inline">{error}</StatusAlert>}
      {quote && <div className="text-gray-200">Spread {formatSpread(quote.halfSpread)} a side</div>}
      <FormInput label="Captured (only if this is an older screenshot)" type="datetime-local" step="1" value={captured} disabled={locked} onChange={setCaptured} />
    </div>
  )
}

const RANGE_OPTIONS = [{ value: '2000', label: '$2,000' }, { value: '500', label: '$500' }]
const EMPTY = { range: '2000', shown: '', up: '', down: '', floor: '', captured: '', expiry: '' }
const REQUIRED_PRICE_FIELDS = ['shown', 'up', 'down', 'floor']
const PRICE_RULE = { min: 0, exclusiveMin: true, required: true, noun: 'price' }
const QUOTE_CHANGED_ERROR = 'The last recorded quote changed while this dialog was open. Close and review the latest quote before removing.'

const n = (value) => value.toLocaleString('en-US')

/** The same numbers typed in from the app, and a way to take back the last quote. */
export default function AppQuoteForm({ last = null, onRecorded }) {
  const [form, setForm] = useState(EMPTY)
  const [fieldErrors, setFieldErrors] = useState({})
  const { hasLock, isBusy, runLocked } = useMutationLocks()
  const saving = isBusy('save')
  const removing = isBusy('remove')
  const busy = saving || removing
  const [error, setError] = useState('')
  const [removeError, setRemoveError] = useState('')
  const [pendingRemoveQuote, setPendingRemoveQuote] = useState(null)
  const [done, setDone] = useState(null)
  const [removed, setRemoved] = useState(false)
  const quoteChanged = Boolean(pendingRemoveQuote && !removing && last?.recordedAt !== pendingRemoveQuote.recordedAt)
  const isDirty = Object.keys(EMPTY).some((key) => form[key] !== EMPTY[key])
  useUnsavedChanges(isDirty || busy)
  const field = (name) => ({
    value: form[name],
    disabled: busy,
    error: fieldErrors[name],
    onChange: (v) => {
      setForm((f) => ({ ...f, [name]: v }))
      if (fieldErrors[name]) {
        const nextError = REQUIRED_PRICE_FIELDS.includes(name) ? validateNumericField(v, PRICE_RULE) : null
        setFieldErrors((prev) => {
          if (!prev[name] && !nextError) return prev
          const next = { ...prev }
          if (nextError) next[name] = nextError
          else delete next[name]
          return next
        })
      }
    },
  })

  const save = () => {
    if (hasLock()) return
    const nextErrors = {}
    for (const key of REQUIRED_PRICE_FIELDS) {
      const message = validateNumericField(form[key], PRICE_RULE)
      if (message) nextErrors[key] = message
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      setError('')
      setDone(null)
      return
    }
    const shown = parseStrictNumber(form.shown)
    const up = parseStrictNumber(form.up)
    const down = parseStrictNumber(form.down)
    const floor = parseStrictNumber(form.floor)
    const range = parseStrictNumber(form.range)
    if (shown === null || up === null || down === null || floor === null || range === null) return
    return runLocked('save', async () => {
      setFieldErrors({})
      setError('')
      setDone(null)
      try {
        const quote = await send({
          source: 'manual', range, shown, up, down, floor,
          ...(form.captured ? { capturedAt: localMs(form.captured) } : {}),
          // Any time that Saturday: the gateway snaps it to the 04:00 New York settlement.
          ...(form.expiry ? { expiry: Date.parse(`${form.expiry}T09:00:00Z`) } : {}),
        })
        setDone(quote)
        setRemoved(false)
        setForm(EMPTY)
        onRecorded()
      } catch (err) {
        setError(formatOperatorErrorText(err?.message))
      }
    })
  }

  const remove = () => {
    const target = pendingRemoveQuote
    if (hasLock() || !target) return
    if (last?.recordedAt !== target.recordedAt) {
      setRemoveError(QUOTE_CHANGED_ERROR)
      return
    }
    return runLocked('remove', async () => {
      setRemoveError('')
      setError('')
      setDone(null)
      setRemoved(false)
      try {
        const res = await apiDelete(`${URL}/${target.recordedAt}`)
        if (res?.ok) {
          setRemoved(true)
          setPendingRemoveQuote(null)
          onRecorded()
        } else {
          setRemoveError(formatOperatorErrorText(describeMutationFailure(res, 'Could not remove the quote')) || 'Could not remove the quote')
        }
      } catch (err) {
        setRemoveError(formatOperatorErrorText(err?.message) || 'Could not remove the quote')
      }
    })
  }

  return (
    <CollapsibleSection
      title="Record an app quote"
      className="text-xs mb-2"
      summaryClassName="min-h-11 py-3.5 text-gray-400 hover:text-gray-200"
      contentClassName="pt-1.5"
    >
      <div className="grid grid-cols-2 gap-1.5">
        <p className="text-2xs text-gray-400 col-span-2">Enter the captured time to the second (from the screenshot), and import the app&apos;s order history after trading — they show which price the app uses.</p>
        <FormSelect label="Range" options={RANGE_OPTIONS} {...field('range')} />
        <FormInput label="Bitcoin price" type="number" rawNumber {...field('shown')} />
        <FormInput label="Up" type="number" rawNumber {...field('up')} />
        <FormInput label="Down" type="number" rawNumber {...field('down')} />
        <FormInput label="Stop (floor, with Up selected)" type="number" rawNumber {...field('floor')} />
        <FormInput label="Expiry (blank: this Saturday)" type="date" className="col-span-2" controlClassName="min-w-0" {...field('expiry')} />
        <FormInput label="Captured (blank: now)" type="datetime-local" step="1" className="col-span-2" {...field('captured')} />
        {error && <StatusAlert tone="error" variant="inline" className="col-span-2">{error}</StatusAlert>}
        <div role="status" className={done || removed ? 'text-gray-200 col-span-2' : 'sr-only'}>
          {done ? `Spread ${formatSpread(done.halfSpread)} a side recorded` : removed && 'Last quote removed'}
        </div>
        <Button onClick={save} loading={saving} loadingLabel="Recording..." disabled={removing} variant="primary" size="sm" className="col-span-2">Record quote</Button>
        {last && (
          <div className="col-span-2 flex flex-wrap justify-between items-center gap-1.5 text-2xs text-gray-400">
            <span>{`Last: Up ${n(last.up)}, Down ${n(last.down)}, floor ${n(last.floor)}`}</span>
            <Button onClick={() => { setRemoveError(''); setPendingRemoveQuote(last) }} disabled={busy} variant="soft-danger" size="sm">Remove last quote</Button>
          </div>
        )}
      </div>
      {pendingRemoveQuote && (
        <ConfirmDialog
          id="remove-last-quote"
          title="Remove last quote?"
          description={`Removes the last recorded quote (Up ${n(pendingRemoveQuote.up)}, Down ${n(pendingRemoveQuote.down)}, floor ${n(pendingRemoveQuote.floor)}).`}
          confirmLabel="Remove quote"
          busyLabel="Removing..."
          onConfirm={remove}
          onClose={() => { setPendingRemoveQuote(null); setRemoveError('') }}
          busy={removing}
          confirmDisabled={quoteChanged}
          error={quoteChanged ? QUOTE_CHANGED_ERROR : removeError}
        />
      )}
    </CollapsibleSection>
  )
}
