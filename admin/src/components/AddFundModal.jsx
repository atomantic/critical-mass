import { FormCheckbox, FormInput, FormSelect } from './ui/FormControls'
import RetryBanner from './ui/RetryBanner'
import StatusAlert from './ui/StatusAlert'
import StatusBadge from './ui/StatusBadge'
import Button from './ui/Button'
import { useContext, useEffect, useRef, useState } from 'react'
import ModalDialog from './ui/ModalDialog'
import { RouterContext } from '../lib/routerContext'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { apiGet, apiPost, describeMutationFailure } from '../utils/apiClient'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import { parseStrictNumber, validateFields } from '../utils/formValidation.mjs'
import { formatExchangeName } from './exchangeStyles'
import { AGGRESSIVENESS_LEVEL_META, computeAggressivenessParams } from './regime/aggressiveness'
import { clearAddFundDraft, saveAddFundDraft } from '../utils/addFundDraft.mjs'
import { buildExchangeKeysPath, RESUME_ADD_FUND } from '../utils/setupReturn.mjs'

const INITIAL_CAPITAL_RULE = { type: 'number', min: 0, exclusiveMin: true }
const DEFAULT_PRESET = 'moderate'
const PRESET_ENTRIES = Object.entries(AGGRESSIVENESS_LEVEL_META)

const PRESET_ACTIVE_CLASSES = {
  green: 'bg-green-800 text-white border-green-400',
  blue: 'bg-blue-600 text-white border-blue-400',
  yellow: 'bg-yellow-800 text-white border-yellow-400',
  red: 'bg-red-700 text-white border-red-400',
}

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

const hasExistingFund = (exchanges, exchange, pair) => {
  if (!pair || !Array.isArray(exchanges)) return false
  const exchangeKey = exchange?.toLowerCase()
  const pairKey = pair.toUpperCase()
  return exchanges.some(fund =>
    fund?.name?.toLowerCase() === exchangeKey &&
    (fund.pair ?? fund.productId)?.toUpperCase() === pairKey
  )
}

const getDefaultPairForExchange = (exchange, exchanges) => {
  const defaultPair = EXCHANGE_FORMATS[exchange]?.defaultPair || ''
  if (!defaultPair) return ''
  return hasExistingFund(exchanges, exchange, defaultPair) ? '' : defaultPair
}

// Mounted only while open (ModalDialog's mount-once contract), so every open
// starts from fresh initial state — no reset-on-open effect needed.
function AddFundDialog({ onClose, onCreated, exchanges = [], initialDraft = null }) {
  // List exchanges that already have funds first, then include every supported exchange.
  const exchangeNames = Array.from(new Set([
    ...(exchanges || []).map(fund => fund.name),
    ...Object.keys(EXCHANGE_FORMATS),
  ]))
  const router = useContext(RouterContext)
  const originPath = router?.location?.pathname || null
  const initialExchange = exchangeNames[0]
  const [initialValues] = useState(() => ({
    exchange: initialExchange,
    pair: getDefaultPairForExchange(initialExchange, exchanges),
    totalAllocation: '5000',
    dryRun: true,
    preset: DEFAULT_PRESET,
  }))
  const [restoredValues] = useState(() => {
    const draft = initialDraft
    if (!draft) return initialValues
    const nextExchange = exchangeNames.includes(draft.exchange) ? draft.exchange : initialValues.exchange
    const nextPair = typeof draft.pair === 'string'
      ? draft.pair
      : getDefaultPairForExchange(nextExchange, exchanges)
    const nextAllocation = typeof draft.totalAllocation === 'string'
      ? draft.totalAllocation
      : initialValues.totalAllocation
    const nextDryRun = typeof draft.dryRun === 'boolean' ? draft.dryRun : initialValues.dryRun
    const nextPreset = AGGRESSIVENESS_LEVEL_META[draft.preset] ? draft.preset : initialValues.preset
    return {
      exchange: nextExchange,
      pair: nextPair,
      totalAllocation: nextAllocation,
      dryRun: nextDryRun,
      preset: nextPreset,
    }
  })
  const [exchange, setExchange] = useState(restoredValues.exchange)
  const [pair, setPair] = useState(restoredValues.pair)
  const [totalAllocation, setTotalAllocation] = useState(restoredValues.totalAllocation)
  const [dryRun, setDryRun] = useState(restoredValues.dryRun)
  const [preset, setPreset] = useState(restoredValues.preset)
  const isDirty = (
    exchange !== initialValues.exchange ||
    pair !== initialValues.pair ||
    totalAllocation !== initialValues.totalAllocation ||
    dryRun !== initialValues.dryRun ||
    preset !== initialValues.preset
  )
  const submittingRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [fieldErrors, setFieldErrors] = useState({})
  const [error, setError] = useState(null)
  const [invalidFocus, setInvalidFocus] = useState(null)
  const [draftSaveFailureHref, setDraftSaveFailureHref] = useState(null)

  useEffect(() => {
    if (invalidFocus) document.getElementById(invalidFocus.id)?.focus()
  }, [invalidFocus])

  const keysUrl = `/api/${exchange}/keys`
  const { data: storedKeys, loading: keysLoading, error: keysError } = useOwnedResource(async options => {
    const result = await apiGet(keysUrl, { ...options, allowEmpty: true })
    if (result.ok || result.status === 404) return { ok: true, data: result.ok ? result.data || {} : {} }
    return { ok: false, error: result.status === 0 ? result.error : 'Failed to load keys' }
  }, { key: keysUrl })
  const {
    data: presetsResponse,
    loading: presetsLoading,
    error: presetsError,
    reload: reloadPresets,
  } = useOwnedResource('/api/presets/aggressiveness', {
    errorMessage: 'Failed to load aggressiveness presets.',
  })
  const presets = presetsResponse?.presets && typeof presetsResponse.presets === 'object'
    ? presetsResponse.presets
    : null
  const selectedPresetParams = presets ? computeAggressivenessParams(preset, presets) : null
  const hasValidSelectedPreset = Boolean(
    selectedPresetParams &&
    typeof selectedPresetParams === 'object' &&
    !Array.isArray(selectedPresetParams) &&
    Object.keys(selectedPresetParams).length > 0,
  )
  const selectedPresetLabel = AGGRESSIVENESS_LEVEL_META[preset]?.label || preset
  const presetUnavailableMessage = presetsError
    ? presetsError
    : !presetsLoading && !hasValidSelectedPreset
      ? `Selected preset "${selectedPresetLabel}" is unavailable. Retry or choose another preset.`
      : null
  const keysConfigured = Boolean(storedKeys?.configured)
  const plainKeysHref = buildExchangeKeysPath(exchange)
  const keysHref = buildExchangeKeysPath(
    exchange,
    originPath ? { returnTo: originPath, resume: RESUME_ADD_FUND } : null,
  )
  const keyBadge = keysLoading
    ? { label: 'Checking', tone: 'muted' }
    : keysError
      ? { label: 'Unavailable', tone: 'warning' }
      : keysConfigured
        ? { label: 'Configured', tone: 'running' }
        : { label: 'Not configured', tone: 'warning' }

  const handleOpenKeys = (event) => {
    if (submittingRef.current || submitting) {
      event.preventDefault()
      return
    }
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
    const saved = saveAddFundDraft({
      exchange,
      pair,
      totalAllocation,
      dryRun,
      preset,
      returnTo: originPath || '/',
    })
    if (!saved) {
      if (isDirty) {
        event.preventDefault()
        setDraftSaveFailureHref(plainKeysHref)
        return
      }
      if (!router?.navigate) return
      event.preventDefault()
      onClose?.()
      router.navigate(plainKeysHref)
      return
    }
    if (!router?.navigate) return
    event.preventDefault()
    onClose?.()
    router.navigate(keysHref)
  }

  const handleConfirmDiscardForKeys = () => {
    if (submittingRef.current || submitting) return
    const targetHref = draftSaveFailureHref || plainKeysHref
    setDraftSaveFailureHref(null)
    clearAddFundDraft()
    onClose?.()
    if (targetHref && router?.navigate) {
      router.navigate(targetHref)
    }
  }

  const handleDismiss = () => {
    clearAddFundDraft()
    onClose?.()
  }

  const handleCancel = () => {
    if (submittingRef.current || submitting) return
    clearAddFundDraft()
    onClose?.()
  }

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
    const prevDefault = getDefaultPairForExchange(exchange, exchanges)
    const nextPair = pair === prevDefault
      ? getDefaultPairForExchange(newExchange, exchanges)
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

    if (!hasValidSelectedPreset) {
      setError(presetsLoading
        ? 'Waiting for aggressiveness presets to finish loading.'
        : presetUnavailableMessage || `Selected preset "${selectedPresetLabel}" is unavailable.`)
      return
    }

    const trimmedPair = pair.trim()
    const allocation = parseStrictNumber(totalAllocation)

    submittingRef.current = true
    setSubmitting(true)
    setDraftSaveFailureHref(null)
    try {
      const payload = {
        pair: trimmedPair,
        productId: trimmedPair,
        totalAllocation: allocation,
        dryRun,
        regime: { aggressiveness: preset, ...selectedPresetParams },
      }
      const res = await apiPost(`/api/${exchange}/funds`, payload)
      if (!res.ok) {
        setError(describeMutationFailure(res, 'Could not create fund', { exchange }))
        return
      }
      clearAddFundDraft()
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

  const showMissingKeysNotice = !keysLoading && !keysError && !keysConfigured

  return (
    <ModalDialog
      onClose={handleDismiss}
      labelledBy="add-fund-title"
      describedBy="add-fund-description"
      maxWidthClassName="max-w-xl"
      dismissible={!submitting}
      dirty={isDirty}
      header={(
        <>
          <h2 id="add-fund-title" className="text-lg font-bold text-white">Add Fund</h2>
          <p id="add-fund-description" className="mt-1.5 text-xs leading-relaxed text-gray-400">
            Create a new trading fund on a supported exchange. The fund is created stopped, and in <span className="text-purple-400">dry-run mode</span> unless you untick the box below. Nothing trades until you press Start, so review your keys and config on the fund dashboard first.
          </p>
        </>
      )}
      footer={(
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <FormCheckbox
            id="addFundDryRun"
            form="add-fund-form"
            label="Start in dry-run mode (recommended)"
            checked={dryRun}
            onChange={submitting ? () => {} : setDryRun}
            onClick={submitting ? event => event.preventDefault() : undefined}
            aria-disabled={submitting || undefined}
            controlClassName="aria-disabled:opacity-50"
          />
          <div className="flex items-center justify-end gap-2 shrink-0">
            <Button
              type="button"
              onClick={handleCancel}
              disabled={submitting}
              variant="quiet" size="md" touchTarget="always"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              form="add-fund-form"
              loading={submitting}
              disabled={!hasValidSelectedPreset}
              variant="primary" size="md" touchTarget="always" className="font-medium"
            >
              Create Fund
            </Button>
          </div>
        </div>
      )}
    >
      <form id="add-fund-form" onSubmit={handleSubmit} noValidate className="space-y-3">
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

        <div
          className={`rounded-md border px-3 text-xs ${
            showMissingKeysNotice
              ? 'border-amber-700/60 bg-amber-950/30 py-2.5'
              : 'border-gray-700 bg-gray-900/50 py-2'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-gray-200 font-medium">{formatExchangeName(exchange)} API keys</span>
              <StatusBadge tone={keyBadge.tone} appearance="soft" size="compact" role="status">
                {keyBadge.label}
              </StatusBadge>
            </div>
            <a
              href={keysHref}
              onClick={handleOpenKeys}
              aria-disabled={submitting || undefined}
              tabIndex={submitting ? -1 : undefined}
              className={`text-blue-400 underline font-medium ${submitting ? 'opacity-50 cursor-not-allowed' : 'hover:text-blue-300'}`}
            >
              {keysConfigured ? 'Manage keys' : 'Configure keys'}
            </a>
          </div>
          {showMissingKeysNotice && (
            <p className="mt-1.5 text-xs leading-snug text-amber-200">
              Starting a {formatExchangeName(exchange)} fund requires configured {formatExchangeName(exchange)} API keys, including in dry-run mode.
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
        </div>

        <fieldset className="space-y-1.5">
          <legend className="block text-sm font-medium text-gray-300">Aggressiveness Preset</legend>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
            {PRESET_ENTRIES.map(([id, meta]) => {
              const isSelected = preset === id
              return (
                <Button
                  key={id}
                  type="button"
                  variant="secondary"
                  size="compact"
                  aria-pressed={isSelected}
                  disabled={submitting}
                  onClick={() => setPreset(id)}
                  className={`w-full justify-center font-medium border ${
                    isSelected
                      ? PRESET_ACTIVE_CLASSES[meta.color]
                      : 'bg-gray-800 text-gray-300 border-gray-600 hover:text-white'
                  }`}
                >
                  {meta.label}
                </Button>
              )
            })}
          </div>
          {presetUnavailableMessage ? (
            <RetryBanner
              variant="inline"
              tone={presetsError ? 'error' : 'warning'}
              message={presetUnavailableMessage}
              onRetry={reloadPresets}
              retrying={presetsLoading}
              disabled={submitting}
              size="compact"
              className="pt-1 text-xs"
            />
          ) : (
            <p className="text-xs text-gray-400">
              {presetsLoading && !hasValidSelectedPreset
                ? 'Loading global preset parameters…'
                : 'Seeds entry spacing and regime scaling from your global preset. You can customize any parameter later.'}
            </p>
          )}
        </fieldset>

        {error && (
          <StatusAlert tone="error" className="text-sm rounded-sm">
            {error}
          </StatusAlert>
        )}
      </form>
      {draftSaveFailureHref && !submitting && (
        <ModalDialog
          labelledBy="add-fund-draft-save-failed-title"
          describedBy="add-fund-draft-save-failed-description"
          maxWidthClassName="max-w-md"
          onClose={() => setDraftSaveFailureHref(null)}
        >
          <h3 id="add-fund-draft-save-failed-title" className="text-white text-lg font-medium mb-3">
            Could Not Save Fund Draft
          </h3>
          <p id="add-fund-draft-save-failed-description" className="text-gray-300 text-sm mb-4">
            Browser session storage is unavailable or full, so your unsaved fund settings cannot be restored automatically after configuring {formatExchangeName(exchange)} API keys. Keep editing, open Exchange Keys in a new tab, or discard your draft and continue.
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="cancel" onClick={() => setDraftSaveFailureHref(null)} data-dialog-initial-focus>
              Keep Editing
            </Button>
            <a
              href={draftSaveFailureHref}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setDraftSaveFailureHref(null)}
              className="inline-flex items-center justify-center rounded-md border border-gray-600 bg-gray-700 hover:bg-gray-600 px-3 py-2 text-sm font-medium text-gray-100 transition-colors"
            >
              Open Keys in New Tab
            </a>
            <Button variant="destructive" onClick={handleConfirmDiscardForKeys}>
              Discard &amp; Continue
            </Button>
          </div>
        </ModalDialog>
      )}
    </ModalDialog>
  )
}

function AddFundModal({ open, ...props }) {
  if (!open) return null
  return <AddFundDialog {...props} />
}

export default AddFundModal
