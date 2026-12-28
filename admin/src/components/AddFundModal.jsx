import { FormCheckbox, FormInput, FormSelect } from './ui/FormControls'
import StatusAlert from './ui/StatusAlert'
import Button from './ui/Button'
import { useEffect, useRef, useState } from 'react'
import ModalDialog from './ui/ModalDialog'
import { apiPost, formatMutationFailure } from '../utils/apiClient'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import { parseStrictNumber, validateFields } from '../utils/formValidation.mjs'
import { formatExchangeName } from './exchangeStyles'

const INITIAL_CAPITAL_RULE = { type: 'number', min: 0, exclusiveMin: true }

/**
 * AddFundModal — create a new (exchange, pair) fund.
 *
 * The modal lets the operator pick a supported exchange,
 * type a pair, set an initial allocation, and choose dry-run mode. The new
 * fund is created via POST /api/:exchange/funds and remains stopped until the
 * operator presses Start from the fund header.
 */

// Per-exchange pair format conventions and defaults
const EXCHANGE_FORMATS = {
  coinbase: {
    placeholder: 'BTC-USDC',
    defaultPair: 'BTC-USDC',
    hint: 'Coinbase format: BASE-QUOTE (e.g. BTC-USDC, ETH-USDC, SOL-USDC)',
    separator: '-',
  },
  gemini: {
    placeholder: 'BTCUSD',
    defaultPair: 'BTCUSD',
    hint: 'Gemini format: BASEQUOTE all uppercase (e.g. BTCUSD, ETHUSD, SOLUSD)',
    separator: '',
  },
  cryptocom: {
    placeholder: 'BTC_USD',
    defaultPair: 'BTC_USD',
    hint: 'Crypto.com format: BASE_QUOTE (e.g. BTC_USD, ETH_USD, CRO_USD)',
    separator: '_',
  },
}

const fallbackFormat = {
  placeholder: 'BTC-USDC',
  defaultPair: 'BTC-USDC',
  hint: 'Enter the trading pair as it appears on the exchange.',
  separator: '-',
}

/**
 * Normalize a pair string to the selected exchange's format.
 * - Uppercase, alphanumeric only
 * - Coinbase: any separator → '-' (BTCUSDC stays as-is, BTC_USD → BTC-USD)
 * - Gemini: separators stripped (BTC-USD → BTCUSD, BTC_USD → BTCUSD)
 * - Crypto.com: any separator → '_' (BTC-USD → BTC_USD)
 */
const formatPairForExchange = (input, exchange) => {
  if (!input) return ''
  // Strip anything that isn't alphanumeric, dash, or underscore
  let cleaned = input.toUpperCase().replace(/[^A-Z0-9_-]/g, '')
  const fmt = EXCHANGE_FORMATS[exchange] || fallbackFormat
  if (fmt.separator === '') {
    return cleaned.replace(/[-_]/g, '')
  }
  if (fmt.separator === '-') {
    return cleaned.replace(/_/g, '-')
  }
  if (fmt.separator === '_') {
    return cleaned.replace(/-/g, '_')
  }
  return cleaned
}

// Mounted only while open (ModalDialog's mount-once contract), so every open
// starts from fresh initial state — no reset-on-open effect needed.
function AddFundDialog({ onClose, onCreated, exchanges = [] }) {
  // List exchanges that already have funds first, then include every supported exchange.
  const exchangeNames = Array.from(new Set([
    ...(exchanges || []).map(fund => fund.name),
    ...Object.keys(EXCHANGE_FORMATS),
  ]))
  const initialExchange = exchangeNames[0]
  const [initialValues] = useState(() => ({
    exchange: initialExchange,
    pair: EXCHANGE_FORMATS[initialExchange]?.defaultPair || '',
    totalAllocation: '5000',
    dryRun: true,
  }))
  const [exchange, setExchange] = useState(initialValues.exchange)
  const [pair, setPair] = useState(initialValues.pair)
  const [totalAllocation, setTotalAllocation] = useState(initialValues.totalAllocation)
  const [dryRun, setDryRun] = useState(initialValues.dryRun)
  const isDirty = (
    exchange !== initialValues.exchange ||
    pair !== initialValues.pair ||
    totalAllocation !== initialValues.totalAllocation ||
    dryRun !== initialValues.dryRun
  )
  const submittingRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [fieldErrors, setFieldErrors] = useState({})
  const [error, setError] = useState(null)
  const [invalidFocus, setInvalidFocus] = useState(null)

  useEffect(() => {
    if (invalidFocus) document.getElementById(invalidFocus.id)?.focus()
  }, [invalidFocus])

  const fmt = EXCHANGE_FORMATS[exchange] || fallbackFormat

  const validateAddFund = (nextPair, nextAllocation, nextExchange) => {
    const exchangeFmt = EXCHANGE_FORMATS[nextExchange] || fallbackFormat
    return validateFields(
      { pair: nextPair, totalAllocation: nextAllocation },
      {
        pair: value => {
          const trimmed = String(value ?? '').trim()
          if (!trimmed) return 'Pair is required.'
          if (!/^[A-Z0-9]{2,8}([-_][A-Z0-9]{2,8})?$/.test(trimmed)) {
            return `Invalid pair format: ${trimmed}. Expected ${exchangeFmt.placeholder} for ${formatExchangeName(nextExchange)}.`
          }
          return null
        },
        totalAllocation: INITIAL_CAPITAL_RULE,
      },
    )
  }

  // When the exchange dropdown changes, re-format the existing pair value
  // to the new exchange's separator convention. This lets the operator type
  // BTC-USDC, switch to gemini, and have it automatically become BTCUSD.
  const handleExchangeChange = (newExchange) => {
    setExchange(newExchange)
    const prevDefault = EXCHANGE_FORMATS[exchange]?.defaultPair
    const nextPair = pair === prevDefault
      ? (EXCHANGE_FORMATS[newExchange]?.defaultPair || '')
      : formatPairForExchange(pair, newExchange)
    setPair(nextPair)
    setFieldErrors(prev => {
      if (!prev.pair) return prev
      const next = { ...prev }
      const pairError = validateAddFund(nextPair, totalAllocation, newExchange).pair
      if (pairError) next.pair = pairError
      else delete next.pair
      return next
    })
  }

  const handlePairChange = (value) => {
    const formatted = formatPairForExchange(value, exchange)
    setPair(formatted)
    setFieldErrors(prev => {
      if (!prev.pair) return prev
      const next = { ...prev }
      const pairError = validateAddFund(formatted, totalAllocation, exchange).pair
      if (pairError) next.pair = pairError
      else delete next.pair
      return next
    })
  }

  const handleAllocationChange = (value) => {
    setTotalAllocation(value)
    setFieldErrors(prev => {
      if (!prev.totalAllocation) return prev
      const next = { ...prev }
      const allocError = validateAddFund(pair, value, exchange).totalAllocation
      if (allocError) next.totalAllocation = allocError
      else delete next.totalAllocation
      return next
    })
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (submittingRef.current) return
    setError(null)

    const nextFieldErrors = validateAddFund(pair, totalAllocation, exchange)
    setFieldErrors(nextFieldErrors)
    if (Object.keys(nextFieldErrors).length) {
      // A new object per attempt, so the focus effect runs on every invalid submit.
      setInvalidFocus({ id: nextFieldErrors.pair ? 'add-fund-pair' : 'add-fund-allocation' })
      return
    }

    const trimmedPair = pair.trim()
    const allocation = parseStrictNumber(totalAllocation)

    submittingRef.current = true
    setSubmitting(true)
    try {
      const res = await apiPost(`/api/${exchange}/funds`, {
        pair: trimmedPair,
        productId: trimmedPair,
        totalAllocation: allocation,
        dryRun,
      })
      if (!res.ok) {
        setError(formatMutationFailure(res, 'Could not create fund', { exchange }))
        return
      }
      // The fund exists now. Whatever the follow-up refresh does, close the
      // modal so the operator is not invited to create it a second time.
      try {
        await onCreated?.({ exchange, pair: trimmedPair })
      } catch (err) {
        console.error('Add fund follow-up failed:', err)
      } finally {
        onClose?.()
      }
    } catch (err) {
      setError(formatOperatorErrorText(err?.message || 'Network error', { exchange }))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <ModalDialog onClose={onClose} labelledBy="add-fund-title" describedBy="add-fund-description" dismissible={!submitting} dirty={isDirty}>
      <h2 id="add-fund-title" className="text-lg font-bold text-white mb-4">Add Fund</h2>
      <p id="add-fund-description" className="text-sm text-gray-400 mb-4">
        Create a new trading fund on a supported exchange. The fund is created stopped, and in <span className="text-purple-400">dry-run mode</span> unless you untick the box below. Nothing trades until you press Start, so review your keys and config on the fund dashboard first.
      </p>

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <FormSelect
          id="add-fund-exchange"
          label="Exchange"
          density="standard"
          controlClassName="min-h-11 aria-disabled:opacity-70"
          value={exchange}
          // A select and a checkbox have no readOnly; ignoring changes keeps
          // focus where a native disabled would drop it.
          onChange={submitting ? () => {} : handleExchangeChange}
          options={exchangeNames.map((name) => ({ value: name, label: formatExchangeName(name) }))}
          aria-disabled={submitting || undefined}
          // Keep the picker closed too, or it accepts a choice the form discards.
          onMouseDown={submitting ? event => event.preventDefault() : undefined}
          onKeyDown={submitting ? event => { if (event.key !== 'Tab') event.preventDefault() } : undefined}
        />

        <FormInput
          id="add-fund-pair"
          label="Pair"
          density="standard"
          controlClassName="min-h-11 font-mono"
          data-dialog-initial-focus
          onFocus={(e) => e.target.select()}
          type="text"
          value={pair}
          error={fieldErrors.pair}
          onChange={handlePairChange}
          placeholder={fmt.placeholder}
          hint={fmt.hint}
          readOnly={submitting}
          autoComplete="off"
        />

        <FormInput
          id="add-fund-allocation"
          label="Initial Capital (quote currency)"
          density="standard"
          controlClassName="min-h-11 font-mono"
          type="number"
          rawNumber
          min="0"
          step="any"
          value={totalAllocation}
          error={fieldErrors.totalAllocation}
          onChange={handleAllocationChange}
          hint="Seeds deposited capital and max deployed for this fund. You can adjust both later in the fund's config."
          readOnly={submitting}
        />

        <FormCheckbox
          id="addFundDryRun"
          label="Start in dry-run mode (recommended)"
          checked={dryRun}
          onChange={submitting ? () => {} : setDryRun}
          onClick={submitting ? event => event.preventDefault() : undefined}
          aria-disabled={submitting || undefined}
          controlClassName="aria-disabled:opacity-50"
        />

        {error && (
          <StatusAlert tone="error" className="text-sm rounded-sm">
            {error}
          </StatusAlert>
        )}

        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-2">
          <Button
            type="button"
            onClick={onClose}
            disabled={submitting}
            variant="quiet" size="md" touchTarget="always"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            loading={submitting}
            variant="primary" size="md" touchTarget="always" className="font-medium"
          >
            Create Fund
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}

function AddFundModal({ open, ...props }) {
  if (!open) return null
  return <AddFundDialog {...props} />
}

export default AddFundModal
