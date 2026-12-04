import RetryBanner from '../ui/RetryBanner'
import { formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { FormInput, FormSelect } from '../ui/FormControls'
import SaveBar from '../ui/SaveBar'
import { useDraftConfig } from '../../hooks/useDraftConfig'
import { useNotify } from '../useToast'
import { ScreenshotQuote } from './AppQuoteForm'
import { memo, useState, useEffect, useRef, useCallback, useId } from 'react'
import { FileText, Camera, Upload, Check, X, Loader2 } from '../icons'
import { Link } from '../../lib/router'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { apiGet, apiPut, apiRequest, describeMutationFailure } from '../../utils/apiClient'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'

const quoteUsdOptions = { decimals: 0, maxDecimals: 3, locale: [] }

const LS_PROVIDER_KEY = 'updown-screenshot-provider'
const LS_MODEL_KEY = 'updown-screenshot-model'
const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024

async function prepareScreenshot(file) {
  let bitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) return file
    context.drawImage(bitmap, 0, 0)
    const type = /^image\/jpe?g$/i.test(file.type) ? 'image/jpeg' : 'image/png'
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.95))
    if (blob?.size && blob.size <= MAX_SCREENSHOT_BYTES) return blob
  } catch {
    // The route attempts to strip metadata from the original file.
  } finally {
    bitmap?.close()
  }
  return file
}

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

function ContractSetup({ initialContract }) {
  const providerSelectId = useId()
  const modelSelectId = useId()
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

  // Screenshot AI state
  const [providers, setProviders] = useState(null) // null = not loaded
  const [providersError, setProvidersError] = useState('')
  const [selectedProvider, setSelectedProvider] = useState(() => localStorage.getItem(LS_PROVIDER_KEY) || '')
  const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem(LS_MODEL_KEY) || '')
  const [analyzing, setAnalyzing] = useState(false)
  const [preview, setPreview] = useState(null) // extracted data from AI
  const [screenshotError, setScreenshotError] = useState('')
  const [screenshotNotice, setScreenshotNotice] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef(null)
  const dropZoneRef = useRef(null)
  const screenshotRequestOwner = useRef(null)
  if (!screenshotRequestOwner.current) screenshotRequestOwner.current = createRequestOwner()

  const prevContextRef = useRef({ provider: selectedProvider, model: selectedModel })
  const initialModelPopulatedRef = useRef(!selectedProvider || Boolean(selectedModel))

  useEffect(() => () => screenshotRequestOwner.current.invalidate(), [])
  useEffect(() => {
    const isFirstRender =
      prevContextRef.current.provider === selectedProvider &&
      prevContextRef.current.model === selectedModel
    if (isFirstRender) return

    const providerChanged = prevContextRef.current.provider !== selectedProvider
    const modelChanged = prevContextRef.current.model !== selectedModel
    prevContextRef.current = { provider: selectedProvider, model: selectedModel }

    if (!providerChanged && modelChanged && !initialModelPopulatedRef.current) {
      initialModelPopulatedRef.current = true
      return
    }
    initialModelPopulatedRef.current = true

    screenshotRequestOwner.current.invalidate()
    setAnalyzing(false)
    setPreview(null)
    setScreenshotError('')
  }, [selectedProvider, selectedModel])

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

  // Fetch available AI providers
  const loadProviders = useCallback(async () => {
    setProvidersError('')
    const result = await apiGet('/api/updown/providers')
    if (result.ok) setProviders(result.data.providers || [])
    else setProvidersError(`Could not load AI providers (${result.error}).`)
  }, [])
  useEffect(() => { loadProviders() }, [loadProviders])

  // Persist provider/model selection
  useEffect(() => {
    if (selectedProvider) localStorage.setItem(LS_PROVIDER_KEY, selectedProvider)
  }, [selectedProvider])
  useEffect(() => {
    if (selectedModel) localStorage.setItem(LS_MODEL_KEY, selectedModel)
  }, [selectedModel])

  // Auto-select model when provider changes
  useEffect(() => {
    const p = providers?.find(p => p.id === selectedProvider)
    if (!p) return
    // Keep current model if it belongs to this provider
    setSelectedModel(model => p.models?.includes(model) ? model : p.defaultModel || p.models?.[0] || '')
  }, [selectedProvider, providers])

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

  const analyzeScreenshot = useCallback(async (file) => {
    if (!selectedProvider) {
      setScreenshotError('Select an AI provider first')
      return
    }
    if (!file?.type?.startsWith('image/')) {
      setScreenshotError('File must be an image')
      return
    }
    if (file.size > MAX_SCREENSHOT_BYTES) {
      setScreenshotError('Image too large (max 20MB)')
      return
    }

    const owner = screenshotRequestOwner.current
    const token = owner.claim()
    setAnalyzing(true)
    setScreenshotError('')
    setScreenshotNotice('')
    setPreview(null)

    const params = new URLSearchParams({ providerId: selectedProvider })
    if (selectedModel) params.set('model', selectedModel)

    const canEncode = typeof createImageBitmap === 'function' && /^image\/(png|jpe?g|webp|gif)$/i.test(file.type)
    const image = canEncode ? await prepareScreenshot(file) : file
    if (!owner.owns(token)) return

    // A superseded request aborts; its AbortError is the owner's cue to stay silent.
    const result = await apiRequest('POST', `/api/updown/screenshot?${params}`, {
      rawBody: image,
      contentType: image.type,
      signal: owner.getSignal(),
    }).catch(() => null)
    if (!owner.owns(token) || !result) return
    setAnalyzing(false)

    if (!result.ok) {
      setScreenshotError(result.status === 0 ? `Request failed: ${result.error}` : result.error)
      return
    }

    setPreview(result.data.extracted)
  }, [selectedProvider, selectedModel])

  // Drag & drop handlers
  const onDragOver = useCallback((e) => { e.preventDefault(); setDragOver(true) }, [])
  const onDragLeave = useCallback(() => setDragOver(false), [])
  const onDrop = useCallback((e) => {
    e.preventDefault()
    setDragOver(false)
    const file = e.dataTransfer?.files?.[0]
    if (file) analyzeScreenshot(file)
  }, [analyzeScreenshot])

  // Paste handler
  useEffect(() => {
    const el = dropZoneRef.current
    if (!el) return
    const handlePaste = (e) => {
      const items = e.clipboardData?.items
      if (!items) return
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          e.preventDefault()
          analyzeScreenshot(item.getAsFile())
          return
        }
      }
    }
    el.addEventListener('paste', handlePaste)
    return () => el.removeEventListener('paste', handlePaste)
  }, [analyzeScreenshot])

  const applyPreview = async () => {
    if (getDraftState().saving || !preview) return
    const extracted = preview
    setPreview(null)
    setScreenshotError('')

    const screenType = extracted.screenType || 'select'
    const hasContractData = extracted.target != null || extracted.stop != null || extracted.range != null || Boolean(extracted.expiryISO)
    if (screenType === 'select' || screenType === 'order' || hasContractData) {
      // Stage the extracted fields and take the same write lock as Save Contract.
      // A rejected write leaves these fields available for a manual retry.
      const ok = await submit({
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
      if (!ok) setScreenshotError('Extracted values were applied to the form but not saved — see the error below Save Contract.')
    }

    // Option premiums must never become BTC perpetual entry prices.
    if (screenType === 'order' || screenType === 'position') {
      setScreenshotNotice('Option details applied to the contract only. Option premiums were not imported into the BTC perp tracker.')
    }
  }

  const currentProviderModels = providers?.find(p => p.id === selectedProvider)?.models || []

  return (
    <div className="bg-gray-800 rounded-lg p-4 border border-gray-700" ref={dropZoneRef} tabIndex={-1}>
      <div className="flex items-center gap-2 mb-3">
        <FileText size={16} className="text-blue-400" />
        <h2 className="text-sm font-semibold">Contract Setup</h2>
      </div>

      {/* Screenshot AI Section */}
      <div className="mb-4 space-y-2">
        <div className="flex items-center gap-2 mb-1">
          <Camera size={14} className="text-purple-400" />
          <span className="text-xs font-medium text-purple-400">Crypto.com Option Screenshot</span>
        </div>

        {/* Provider / Model selectors */}
        <div className="grid grid-cols-2 gap-2">
          <select
            id={providerSelectId}
            aria-label="AI Provider"
            value={selectedProvider}
            onChange={e => setSelectedProvider(e.target.value)}
            className="bg-gray-900 border border-gray-700 rounded-sm px-2 py-1 text-xs text-white focus:outline-hidden focus:border-purple-500 focus-visible:ring-2 focus-visible:ring-purple-400"
          >
            <option value="">Provider...</option>
            {(providers || []).map(p => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <select
            id={modelSelectId}
            aria-label="AI Model"
            value={selectedModel}
            onChange={e => setSelectedModel(e.target.value)}
            disabled={!currentProviderModels.length}
            className="bg-gray-900 border border-gray-700 rounded-sm px-2 py-1 text-xs text-white focus:outline-hidden focus:border-purple-500 focus-visible:ring-2 focus-visible:ring-purple-400 disabled:opacity-50"
          >
            <option value="">Model...</option>
            {currentProviderModels.map(m => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </div>
        {providersError ? (
          <RetryBanner
            variant="inline"
            className="justify-between text-xs bg-red-900/20 rounded-sm px-2 py-1"
            message={providersError}
            onRetry={loadProviders}
            size="xs"
          />
        ) : providers?.length === 0 && (
          <div className="text-xs text-gray-400">
            No enabled API providers. Add one on the{' '}
            <Link to="/ai" className="text-blue-400 hover:text-blue-300 underline">AI Providers</Link>
            {' '}page to read screenshots.
          </div>
        )}

        {/* The wrapper stays a drop target while the file picker button is disabled. */}
        <div onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
          {/* eslint-disable-next-line no-restricted-syntax -- file picker drop zone */}
          <button
            type="button"
            aria-label={analyzing ? 'Upload screenshot' : undefined}
            onClick={() => fileInputRef.current?.click()}
            disabled={analyzing}
            className={`w-full border-2 border-dashed rounded-lg p-3 text-center cursor-pointer transition-colors focus-visible:ring-2 focus-visible:ring-purple-400 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-800 disabled:pointer-events-none ${
              dragOver
                ? 'border-purple-400 bg-purple-900/20'
                : analyzing
                  ? 'border-yellow-500/50 bg-yellow-900/10'
                  : 'border-gray-600 hover:border-gray-500 hover:bg-gray-700/30'
            }`}
          >
            {analyzing ? (
              <span className="flex items-center justify-center gap-2 text-yellow-400" aria-hidden="true">
                <Loader2 size={16} className="animate-spin" />
                <span className="text-xs">Analyzing screenshot...</span>
              </span>
            ) : (
              <span className="flex items-center justify-center gap-2 text-gray-400">
                <Upload size={14} />
                <span className="text-xs">Drop, paste, or click to upload screenshot</span>
              </span>
            )}
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={e => {
            const file = e.target.files?.[0]
            if (file) analyzeScreenshot(file)
            e.target.value = ''
          }}
        />
        <div className="sr-only" role="status" aria-live="polite">
          {analyzing && 'Analyzing screenshot...'}
          {preview && 'Extracted screenshot values are ready'}
        </div>

        {/* Error display */}
        {screenshotError && (
          <div className="text-xs text-red-400 bg-red-900/20 rounded-sm px-2 py-1" role="alert">
            {screenshotError}
          </div>
        )}
        {screenshotNotice && (
          <div className="text-xs text-blue-300 bg-blue-900/20 border border-blue-700/40 rounded-sm p-2" role="status">
            {screenshotNotice}
          </div>
        )}

        {/* Preview overlay */}
        {preview && (
          <div className="bg-gray-900 border border-purple-500/50 rounded-lg p-3 space-y-2">
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-medium text-purple-400">Extracted Values</span>
              {preview.screenType && (
                <span className={`text-2xs px-1.5 py-0.5 rounded font-medium ${
                  preview.screenType === 'select' ? 'bg-blue-900/50 text-blue-400' :
                  preview.screenType === 'order' ? 'bg-yellow-900/50 text-yellow-400' :
                  'bg-green-900/50 text-green-400'
                }`}>
                  {preview.screenType === 'select' ? 'Select Screen' : preview.screenType === 'order' ? 'Order Screen' : 'Position Screen'}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
              {preview.direction && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Direction</span>
                  <span className={`font-medium ${preview.direction === 'Up' ? 'text-green-400' : 'text-red-400'}`}>{preview.direction}</span>
                </div>
              )}
              {/* Select screen fields */}
              {preview.screenType !== 'position' && preview.range && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Range</span>
                  <span className="text-white font-medium">${preview.range}</span>
                </div>
              )}
              {preview.screenType !== 'position' && preview.target && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Target</span>
                  <span className="text-green-400 font-medium">{formatUsd(preview.target, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.screenType !== 'position' && preview.stop && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Stop</span>
                  <span className="text-red-400 font-medium">{formatUsd(preview.stop, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.currentPrice && (
                <div className="flex justify-between">
                  <span className="text-gray-400">BTC Price</span>
                  <span className="text-white font-medium">{formatUsd(preview.currentPrice, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.expiresIn && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Expires</span>
                  <span className="text-white font-medium">{preview.expiresIn}</span>
                </div>
              )}
              {/* Select screen: string maxProfit/maxLoss */}
              {preview.screenType === 'select' && preview.maxProfit && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Max Profit</span>
                  <span className="text-green-400 font-medium">{preview.maxProfit}</span>
                </div>
              )}
              {preview.screenType === 'select' && preview.maxLoss && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Max Loss</span>
                  <span className="text-red-400 font-medium">{preview.maxLoss}</span>
                </div>
              )}
              {/* Order screen fields */}
              {preview.screenType === 'order' && preview.contractPrice && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Contract Price</span>
                  <span className="text-white font-medium">{formatUsd(preview.contractPrice, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.screenType === 'order' && preview.contracts && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Contracts</span>
                  <span className="text-white font-medium">{preview.contracts}</span>
                </div>
              )}
              {preview.screenType === 'order' && preview.maxProfitAmount != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Max Profit</span>
                  <span className="text-green-400 font-medium">{formatUsd(preview.maxProfitAmount, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.screenType === 'order' && preview.maxLossAmount != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Max Loss</span>
                  <span className="text-red-400 font-medium">{formatUsd(preview.maxLossAmount, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.screenType === 'order' && preview.youPay != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">You Pay</span>
                  <span className="text-yellow-400 font-medium">{formatUsd(preview.youPay, quoteUsdOptions)}</span>
                </div>
              )}
              {/* Position screen fields */}
              {preview.screenType === 'position' && preview.entryPrice && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Entry Price</span>
                  <span className="text-white font-medium">{formatUsd(preview.entryPrice, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.screenType === 'position' && preview.priceToClose != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Price to Close</span>
                  <span className="text-white font-medium">{formatUsd(preview.priceToClose, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.screenType === 'position' && preview.unrealizedPnl != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Unrealized P&L</span>
                  <span className={`font-medium ${pnlColorClass(preview.unrealizedPnl)}`}>
                    {formatUsd(preview.unrealizedPnl, { ...quoteUsdOptions, signed: true })}
                  </span>
                </div>
              )}
              {preview.screenType === 'position' && preview.contracts && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Contracts</span>
                  <span className="text-white font-medium">{preview.contracts}</span>
                </div>
              )}
              {preview.screenType === 'position' && preview.expiresOn && (
                <div className="flex justify-between col-span-2">
                  <span className="text-gray-400">Expires on</span>
                  <span className="text-white font-medium">{preview.expiresOn}</span>
                </div>
              )}
            </div>
            {preview.screenType === 'select' && preview.direction === 'Up' && <ScreenshotQuote extracted={preview} />}
            {preview.screenType === 'select' && preview.direction === 'Down' && <div className="text-xs text-gray-400">To record the spread, select Up in the app and take the screenshot again.</div>}
            <div className="flex gap-2 pt-1">
              <Button
                onClick={applyPreview}
                disabled={saving}
                variant="purple" size="compact-xs" className="flex-1 font-medium gap-1"
              >
                <Check size={12} /> Apply
              </Button>
              <Button
                onClick={() => setPreview(null)}
                variant="secondary" size="compact-xs" className="flex-1 font-medium gap-1"
              >
                <X size={12} /> Cancel
              </Button>
            </div>
          </div>
        )}
      </div>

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
        {saveError && <div className="text-xs text-red-400" role="alert">{saveError}</div>}
      </div>
    </div>
  )
}

export default memo(ContractSetup)
