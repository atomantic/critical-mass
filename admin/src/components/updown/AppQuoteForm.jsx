import { useEffect, useRef, useState } from 'react'
import Button from '../ui/Button'
import CollapsibleSection from '../ui/CollapsibleSection'
import StatusAlert from '../ui/StatusAlert'
import { FormInput, FormSelect } from '../ui/FormControls'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { useUnsavedChanges } from '../../lib/routerContext'
import { apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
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

const n = (value) => value.toLocaleString('en-US')

/** The same numbers typed in from the app, and a way to take back the last quote. */
export default function AppQuoteForm({ last = null, onRecorded }) {
  const [form, setForm] = useState(EMPTY)
  const { isBusy, runLocked } = useMutationLocks()
  const saving = isBusy('quote')
  const [error, setError] = useState('')
  const [done, setDone] = useState(null)
  const [removed, setRemoved] = useState(false)
  const isDirty = Object.keys(EMPTY).some((key) => form[key] !== EMPTY[key])
  useUnsavedChanges(isDirty || saving)
  const field = (name) => ({
    value: form[name],
    disabled: saving,
    onChange: (v) => setForm((f) => ({ ...f, [name]: v })),
  })

  const save = () => runLocked('quote', async () => {
    setError('')
    setDone(null)
    try {
      const quote = await send({
        source: 'manual', range: Number(form.range), shown: Number(form.shown), up: Number(form.up), down: Number(form.down), floor: Number(form.floor),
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

  const remove = () => runLocked('quote', async () => {
    setError('')
    setDone(null)
    setRemoved(false)
    try {
      const res = await apiDelete(`${URL}/${last.recordedAt}`)
      if (res?.ok) {
        setRemoved(true)
        onRecorded()
      } else {
        setError(describeMutationFailure(res, 'Could not remove the quote'))
      }
    } catch (err) {
      setError(err?.message || 'Could not remove the quote')
    }
  })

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
        <Button onClick={save} disabled={saving} variant="primary" size="sm" className="col-span-2">Record quote</Button>
        {last && (
          <div className="col-span-2 flex flex-wrap justify-between items-center gap-1.5 text-2xs text-gray-400">
            <span>{`Last: Up ${n(last.up)}, Down ${n(last.down)}, floor ${n(last.floor)}`}</span>
            <Button onClick={remove} disabled={saving} variant="soft-danger" size="sm">Remove last quote</Button>
          </div>
        )}
      </div>
    </CollapsibleSection>
  )
}
