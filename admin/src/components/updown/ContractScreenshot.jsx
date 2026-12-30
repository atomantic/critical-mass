import RetryBanner from '../ui/RetryBanner'
import StatusAlert from '../ui/StatusAlert'
import { formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import { DARK_BOUNDARY_TOKENS } from '../ui/contrastTokens.mjs'
import { FormSelect } from '../ui/FormControls'
import { ScreenshotQuote } from './AppQuoteForm'
import { recordAppQuote } from './app-quote-api'
import { useState, useEffect, useRef, useCallback } from 'react'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { Camera, Upload, Check, X, Loader2 } from '../icons'
import { Link } from '../../lib/router'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { apiGet, apiRequest } from '../../utils/apiClient'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { hasContractFields } from '../../utils/screenshotContractFields.mjs'
import { readStorageItem, writeStorageItem } from '../../utils/safeStorage.mjs'

const quoteUsdOptions = { decimals: 0, maxDecimals: 3 }

// Order and Position screens describe an option holding; only their contract fields are used.
const isOptionDetails = extracted => ['order', 'position'].includes(extracted.screenType)

const LS_PROVIDER_KEY = 'updown-screenshot-provider'
const LS_MODEL_KEY = 'updown-screenshot-model'
const MAX_SCREENSHOT_BYTES = 20 * 1024 * 1024

async function readProviders(options) {
  const result = await apiGet('/api/updown/providers', options)
  return result.ok
    ? { ok: true, data: result.data.providers || [] }
    : { ok: false, error: `Could not load AI providers (${formatOperatorErrorText(result.error)}).` }
}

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

export default function ContractScreenshot({ rootRef: dropZoneRef, saving, onApply }) {
  // Screenshot AI state
  const { data: providers, error: providersError, loading: providersLoading, reload: loadProviders } = useOwnedResource(readProviders) // null = not loaded
  const [selectedProvider, setSelectedProvider] = useState(() => readStorageItem(LS_PROVIDER_KEY, '') || '')
  const [selectedModel, setSelectedModel] = useState(() => readStorageItem(LS_MODEL_KEY, '') || '')
  const [analyzing, setAnalyzing] = useState(false)
  const [preview, setPreview] = useState(null) // extracted data from AI
  const [quoteDraft, setQuoteDraft] = useState(null) // quote body that the app accepted for this preview
  const [recordingQuote, setRecordingQuote] = useState(false)
  const recordingRef = useRef(false) // synchronous guard against a double click before the state update lands
  const [screenshotError, setScreenshotError] = useState('')
  const [screenshotNotice, setScreenshotNotice] = useState('')
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef(null)
  const screenshotRequestOwner = useRef(null)
  if (!screenshotRequestOwner.current) screenshotRequestOwner.current = createRequestOwner()

  const providersLoaded = !providersLoading && !providersError && Array.isArray(providers)
  const effectiveProvider = providersLoaded && providers.some(p => p.id === selectedProvider)
    ? selectedProvider
    : ''
  const effectiveProviderRef = useRef(effectiveProvider)
  effectiveProviderRef.current = effectiveProvider

  const prevContextRef = useRef({ provider: effectiveProvider, model: selectedModel })
  const initialModelPopulatedRef = useRef(!selectedProvider || Boolean(selectedModel))

  useEffect(() => () => screenshotRequestOwner.current.invalidate(), [])
  useEffect(() => {
    const prevProvider = prevContextRef.current.provider
    const prevModel = prevContextRef.current.model
    const isFirstRender = prevProvider === effectiveProvider && prevModel === selectedModel
    if (isFirstRender) return

    const providerChanged = prevProvider !== effectiveProvider
    const modelChanged = prevModel !== selectedModel
    prevContextRef.current = { provider: effectiveProvider, model: selectedModel }

    // Activating a provider from empty cannot supersede a valid in-flight request.
    if (providerChanged && !prevProvider && !modelChanged) return

    if (!providerChanged && modelChanged && !initialModelPopulatedRef.current) {
      initialModelPopulatedRef.current = true
      return
    }
    initialModelPopulatedRef.current = true

    screenshotRequestOwner.current.invalidate()
    setAnalyzing(false)
    setPreview(null)
    setScreenshotError('')
  }, [effectiveProvider, selectedModel])

  // Clear a stored/pending selection once the loaded provider list proves it no longer exists.
  useEffect(() => {
    if (!providersLoaded || recordingRef.current) return
    if (selectedProvider && !providers.some(p => p.id === selectedProvider)) {
      setSelectedProvider('')
      setSelectedModel('')
    }
  }, [providersLoaded, providers, selectedProvider, recordingQuote])

  // Persist provider/model selection
  useEffect(() => {
    if (selectedProvider) writeStorageItem(LS_PROVIDER_KEY, selectedProvider)
  }, [selectedProvider])
  useEffect(() => {
    if (selectedModel) writeStorageItem(LS_MODEL_KEY, selectedModel)
  }, [selectedModel])

  // Auto-select model when provider changes
  useEffect(() => {
    const p = effectiveProvider ? providers.find(p => p.id === effectiveProvider) : null
    if (!p || recordingRef.current) return
    // Keep current model if it belongs to this provider
    setSelectedModel(model => p.models?.includes(model) ? model : p.defaultModel || p.models?.[0] || '')
  }, [effectiveProvider, providers, recordingQuote])

  const analyzeScreenshot = useCallback(async (file) => {
    // A new screenshot would replace the preview whose quote is being recorded: wait for that first.
    if (recordingRef.current) return
    if (!effectiveProvider || effectiveProviderRef.current !== effectiveProvider) {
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

    const params = new URLSearchParams({ providerId: effectiveProvider })
    if (selectedModel) params.set('model', selectedModel)

    const canEncode = typeof createImageBitmap === 'function' && /^image\/(png|jpe?g|webp|gif)$/i.test(file.type)
    const image = canEncode ? await prepareScreenshot(file) : file
    if (!owner.owns(token) || effectiveProviderRef.current !== effectiveProvider) return

    // A superseded request aborts; its AbortError is the owner's cue to stay silent.
    const result = await apiRequest('POST', `/api/updown/screenshot?${params}`, {
      rawBody: image,
      contentType: image.type,
      signal: owner.getSignal(),
    }).catch(() => null)
    if (!owner.owns(token) || !result) return
    setAnalyzing(false)

    if (!result.ok) {
      const formatted = formatOperatorErrorText(result.error)
      setScreenshotError(result.status === 0 ? `Request failed: ${formatted}` : formatted)
      return
    }

    setPreview(result.data.extracted)
  }, [effectiveProvider, selectedModel])

  const uploadDisabled = analyzing || !effectiveProvider

  // Drag & drop handlers
  const onDragOver = useCallback((e) => {
    e.preventDefault()
    if (effectiveProvider) setDragOver(true)
  }, [effectiveProvider])
  const onDragLeave = useCallback(() => setDragOver(false), [])
  const onDrop = useCallback((e) => {
    e.preventDefault()
    setDragOver(false)
    if (!effectiveProvider) return
    const file = e.dataTransfer?.files?.[0]
    if (file) analyzeScreenshot(file)
  }, [analyzeScreenshot, effectiveProvider])

  // Paste handler
  useEffect(() => {
    const el = dropZoneRef.current
    if (!el) return
    const handlePaste = (e) => {
      if (!effectiveProvider) return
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
  }, [analyzeScreenshot, dropZoneRef, effectiveProvider])

  const applyPreview = async ({ withQuote = false } = {}) => {
    if (saving || !preview || recordingRef.current) return
    const extracted = preview
    setScreenshotError('')
    if (withQuote) {
      // Record the quote first: if the app refuses it, keep the preview open so nothing is lost.
      // While the POST is pending the preview's buttons stay disabled, so no second click can start another.
      if (!quoteDraft) return
      recordingRef.current = true
      setRecordingQuote(true)
      try {
        await recordAppQuote(quoteDraft)
      } catch (err) {
        setScreenshotError(`Quote not recorded, contract not applied: ${formatOperatorErrorText(err?.message)}`)
        return
      } finally {
        recordingRef.current = false
        setRecordingQuote(false)
      }
    }
    setPreview(null)
    setQuoteDraft(null)
    if (!await onApply(extracted)) {
      setScreenshotError('Extracted values were applied to the form but not saved — see the error below Save Contract.')
    } else if (isOptionDetails(extracted)) {
      setScreenshotNotice('Option details applied to the contract only. Option premiums were not imported into the BTC perp tracker.')
    }
  }

  const currentProviderModels = effectiveProvider ? (providers.find(p => p.id === effectiveProvider)?.models || []) : []
  const nothingToApply = Boolean(preview) && !hasContractFields(preview)
  const nothingToApplyMessage = nothingToApply && (isOptionDetails(preview)
    ? 'No contract fields were found. Option position and order details are not imported into the BTC perp tracker.'
    : 'No contract values could be read from this screenshot.')

  return (
    <>
      {/* Screenshot AI Section */}
      <div className="mb-4 space-y-2">
        <div className="flex items-center gap-2 mb-1">
          <Camera size={14} className="text-purple-400" />
          <span className="text-xs font-medium text-purple-400">Crypto.com Option Screenshot</span>
        </div>

        {/* Provider / Model selectors */}
        <div className="grid grid-cols-2 gap-2">
          <FormSelect
            label="AI Provider"
            value={effectiveProvider}
            onChange={setSelectedProvider}
            disabled={recordingQuote}
            controlClassName="disabled:opacity-50"
            options={[
              { value: '', label: 'Provider...' },
              ...(providers || []).map(p => ({ value: p.id, label: p.name })),
            ]}
          />
          <FormSelect
            label="AI Model"
            value={selectedModel}
            onChange={setSelectedModel}
            disabled={recordingQuote || !currentProviderModels.length}
            controlClassName="disabled:opacity-50"
            options={[
              { value: '', label: 'Model...' },
              ...currentProviderModels.map(m => ({ value: m, label: m })),
            ]}
          />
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
            disabled={uploadDisabled}
            className={`w-full border-2 border-dashed rounded-lg p-3 text-center transition-colors focus-visible:ring-2 focus-visible:ring-purple-400 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-800 disabled:pointer-events-none ${
              dragOver
                ? 'border-purple-400 bg-purple-900/20 cursor-pointer'
                : analyzing
                  ? 'border-yellow-500/50 bg-yellow-900/10'
                  : !effectiveProvider
                    ? 'border-gray-700 bg-gray-900/30 opacity-60 cursor-not-allowed'
                    : `cursor-pointer ${DARK_BOUNDARY_TOKENS.inactiveControl} ${DARK_BOUNDARY_TOKENS.inactiveControlHover} hover:bg-gray-700/30`
            }`}
          >
            {analyzing ? (
              <span className="flex items-center justify-center gap-2 text-yellow-400" aria-hidden="true">
                <Loader2 size={16} className="animate-spin" />
                <span className="text-xs">Analyzing screenshot...</span>
              </span>
            ) : !effectiveProvider ? (
              <span className="flex items-center justify-center gap-2 text-gray-400">
                <Upload size={14} />
                <span className="text-xs">Add an AI provider to upload screenshots</span>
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
            e.target.value = ''
            if (!file || !effectiveProvider) return
            analyzeScreenshot(file)
          }}
        />
        <div className="sr-only" role="status" aria-live="polite">
          {analyzing && 'Analyzing screenshot...'}
          {preview && (nothingToApply ? 'The screenshot has nothing to apply' : 'Extracted screenshot values are ready')}
        </div>

        {/* Error display */}
        {screenshotError && (
          <StatusAlert tone="error" size="compact">
            {screenshotError}
          </StatusAlert>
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
              {preview.range != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Range</span>
                  <span className="text-white font-medium">${preview.range}</span>
                </div>
              )}
              {preview.target != null && (
                <div className="flex justify-between">
                  <span className="text-gray-400">Target</span>
                  <span className="text-green-400 font-medium">{formatUsd(preview.target, quoteUsdOptions)}</span>
                </div>
              )}
              {preview.stop != null && (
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
              {preview.expiresOn && (
                <div className="flex justify-between col-span-2">
                  <span className="text-gray-400">Expires on</span>
                  <span className="text-white font-medium">{preview.expiresOn}</span>
                </div>
              )}
            </div>
            {!nothingToApply && preview.screenType === 'select' && preview.direction === 'Up' && <ScreenshotQuote extracted={preview} onDraft={setQuoteDraft} locked={recordingQuote} />}
            {!nothingToApply && preview.screenType === 'select' && preview.direction === 'Down' && <div className="text-xs text-gray-400">To record the spread, select Up in the app and take the screenshot again.</div>}
            {nothingToApply && <div className="text-xs text-gray-400">{nothingToApplyMessage}</div>}
            <div className="flex flex-wrap gap-2 pt-1">
              {nothingToApply ? null : preview.screenType === 'select' && preview.direction === 'Up' ? (
                <>
                  <Button
                    onClick={() => applyPreview({ withQuote: true })}
                    disabled={saving || recordingQuote || !quoteDraft}
                    variant="purple" size="compact-xs" className="flex-1 font-medium gap-1"
                  >
                    <Check size={12} /> {recordingQuote ? 'Recording quote...' : 'Apply and record quote'}
                  </Button>
                  <Button
                    onClick={() => applyPreview()}
                    disabled={saving || recordingQuote}
                    variant="secondary" size="compact-xs" className="flex-1 font-medium gap-1"
                  >
                    Apply contract only
                  </Button>
                </>
              ) : (
                <Button
                  onClick={() => applyPreview()}
                  disabled={saving}
                  variant="purple" size="compact-xs" className="flex-1 font-medium gap-1"
                >
                  <Check size={12} /> Apply
                </Button>
              )}
              <Button
                onClick={() => setPreview(null)}
                disabled={recordingQuote}
                variant="secondary" size="compact-xs" className="flex-1 font-medium gap-1"
              >
                <X size={12} /> {nothingToApply ? 'Dismiss' : 'Cancel'}
              </Button>
            </div>
          </div>
        )}
      </div>

    </>
  )
}
