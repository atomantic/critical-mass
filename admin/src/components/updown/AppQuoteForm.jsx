import { useEffect, useRef, useState } from 'react'
import Button from '../ui/Button'
import { FormInput, FormSelect } from '../ui/FormControls'
import { apiDelete, apiPost, describeMutationFailure } from '../../utils/apiClient'
import { formatSpread } from '../../utils/format.mjs'

// Quotes the operator confirms from the Crypto.com app. They set the spread and the
// listed contracts, so nothing is recorded without a click.

const URL = '/api/updown/app-quotes'
const localMs = (value) => (value ? new Date(value).getTime() : undefined)

async function send(body) {
  const res = await apiPost(URL, body)
  if (!res.ok) throw new Error(describeMutationFailure(res, 'Could not record the quote'))
  return res.data.quote
}

/** Offers the quote read from an Up select screenshot. */
export function ScreenshotQuote({ extracted }) {
  const [captured, setCaptured] = useState('')
  const [quote, setQuote] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [recorded, setRecorded] = useState(false)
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
    setQuote(null)
    setError('')
    setRecorded(false)
    send({ preview: true, ...build() })
      .then((q) => { if (active) setQuote(q) })
      .catch((err) => { if (active) setError(err.message) })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- build reads only these two
  }, [extracted, captured])

  const save = async () => {
    setSaving(true)
    setError('')
    try {
      setQuote(await send(build()))
      setRecorded(true)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="border-t border-gray-700 pt-2 space-y-1.5 text-xs">
      {error && <div role="alert" className="text-red-400">{error}</div>}
      {quote && !recorded && <div className="text-gray-200">Spread {formatSpread(quote.halfSpread)} a side</div>}
      <div role="status" className={quote && recorded ? 'text-gray-200' : 'sr-only'}>
        {quote && recorded && `Spread ${formatSpread(quote.halfSpread)} a side recorded`}
      </div>
      <FormInput label="Captured (only if this is an older screenshot)" type="datetime-local" step="1" value={captured} disabled={saving} onChange={setCaptured} />
      {quote && !recorded && <Button onClick={save} disabled={saving} variant="primary" size="compact-xs" className="w-full">Record quote</Button>}
    </div>
  )
}

const RANGE_OPTIONS = [{ value: '2000', label: '$2,000' }, { value: '500', label: '$500' }]
const EMPTY = { range: '2000', shown: '', up: '', down: '', floor: '', captured: '', expiry: '' }

const n = (value) => value.toLocaleString('en-US')

/** The same numbers typed in from the app, and a way to take back the last quote. */
export default function AppQuoteForm({ last = null, onRecorded }) {
  const [form, setForm] = useState(EMPTY)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(null)
  const field = (name) => ({
    value: form[name],
    disabled: saving,
    onChange: (v) => setForm((f) => ({ ...f, [name]: v })),
  })

  const save = async () => {
    setSaving(true)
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
      setForm(EMPTY)
      onRecorded()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    setSaving(true)
    setError('')
    setDone(null)
    const res = await apiDelete(`${URL}/${last.recordedAt}`)
    setSaving(false)
    if (res.ok) onRecorded()
    else setError(describeMutationFailure(res, 'Could not remove the quote'))
  }

  return (
    <details className="text-xs mb-2">
      <summary className="min-h-11 py-3.5 cursor-pointer text-gray-400">Record an app quote</summary>
      <div className="grid grid-cols-2 gap-1.5 mt-1.5">
        <p className="text-2xs text-gray-400 col-span-2">Enter the captured time to the second (from the screenshot), and import the app&apos;s order history after trading — they show which price the app uses.</p>
        <FormSelect label="Range" options={RANGE_OPTIONS} {...field('range')} />
        <FormInput label="Bitcoin price" type="number" rawNumber {...field('shown')} />
        <FormInput label="Up" type="number" rawNumber {...field('up')} />
        <FormInput label="Down" type="number" rawNumber {...field('down')} />
        <FormInput label="Stop (floor, with Up selected)" type="number" rawNumber {...field('floor')} />
        <FormInput label="Expiry (blank: this Saturday)" type="date" className="col-span-2" controlClassName="min-w-0" {...field('expiry')} />
        <FormInput label="Captured (blank: now)" type="datetime-local" step="1" className="col-span-2" {...field('captured')} />
        {error && <div role="alert" className="text-red-400 col-span-2">{error}</div>}
        <div role="status" className={done ? 'text-gray-200 col-span-2' : 'sr-only'}>
          {done && `Spread ${formatSpread(done.halfSpread)} a side recorded`}
        </div>
        <Button onClick={save} disabled={saving} variant="primary" size="sm" className="col-span-2">Record quote</Button>
        {last && (
          <div className="col-span-2 flex flex-wrap justify-between items-center gap-1.5 text-2xs text-gray-400">
            <span>{`Last: Up ${n(last.up)}, Down ${n(last.down)}, floor ${n(last.floor)}`}</span>
            <Button onClick={remove} disabled={saving} variant="soft-danger" size="sm">Remove last quote</Button>
          </div>
        )}
      </div>
    </details>
  )
}
