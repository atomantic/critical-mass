import { useOwnedResource } from '../hooks/useOwnedResource'
import { createRequestOwner } from '../utils/requestOwner.mjs'
import LoadingState from './ui/LoadingState'
import Card from './ui/Card'
import StickySaveBar from './ui/StickySaveBar'
import StatusAlert from './ui/StatusAlert'
import StatusBadge from './ui/StatusBadge'
import { formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import { TOUCH_TARGET_RESET } from './ui/touchTarget'
import { FormInput } from './ui/FormControls'
import RetryBanner from './ui/RetryBanner'
import { useState, useEffect, useId, useMemo, useRef } from 'react'
import DestructiveConfirmation from './ui/DestructiveConfirmation'
import { plural } from '../utils/plural.mjs'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../utils/apiClient'
import { computeKeysDiffItems } from '../utils/settingsDiff.mjs'
import { useNotify } from './useToast'
import { useUnsavedChanges } from '../lib/routerContext'
import { formatExchangeName } from './exchangeStyles'
import { formatOperatorErrorText, scrubOperatorErrorText } from '../utils/formatOperatorError.mjs'

function getConnectionResult(testResult, exchangeName, exchange) {
  if (!testResult) return null
  if (!testResult.success) {
    const rawError = typeof testResult.error === 'string' ? testResult.error.trim() : ''
    const scrubbedRaw = scrubOperatorErrorText(rawError)
    const formattedError = rawError ? formatOperatorErrorText(rawError, { exchange, allowRetry: true }) : ''
    const technicalDetail = scrubbedRaw && formattedError && formattedError !== scrubbedRaw
      ? scrubbedRaw
      : null
    return {
      heading: 'Connection failed',
      details: formattedError,
      technicalDetail,
    }
  }

  let details = ''
  if (testResult.balance) {
    const currency = testResult.quoteCurrency
    const precision = currency === 'BTC' || currency === 'ETH' ? 8 : 2
    const available = testResult.balance.available
    const amount = Number.isFinite(Number(available)) ? Number(available).toFixed(precision) : String(available ?? '')
    details = `Available${currency ? ` ${currency}` : ''}: ${amount}`
    if (currency && testResult.productId) details += ` (quote currency of ${testResult.productId})`
    if (currency && Number(available) === 0) details += ` No ${currency} balance found on this account.`
  }

  return { heading: `✓ Connected to ${exchangeName}`, details }
}

const EXCHANGE_FIELD_CONFIGS = {
  coinbase: {
    title: 'Coinbase Advanced Trade API',
    description: 'Configure your Coinbase Advanced Trade API credentials. Keys must be generated through the Coinbase Developer Platform (CDP) — regular Coinbase API keys are not supported.',
    portalUrl: 'https://portal.cdp.coinbase.com/api-keys/secret',
    portalLabel: 'Coinbase Developer Platform (CDP)',
    notice: 'Critical Mass requires Coinbase Advanced API (CDP) credentials. Do NOT use regular or legacy Coinbase API keys from coinbase.com/settings/api — standard API secrets cannot authenticate and will fail. When you create the key, open Advanced settings and set the signature algorithm to ECDSA. The portal\'s default (Ed25519) will not work.',
    fields: [
      { key: 'name', label: 'API Key Name', type: 'text', placeholder: 'organizations/.../apiKeys/...', help: 'The CDP API key name (starts with "organizations/"). Regular Coinbase API keys do not use this format.' },
      { key: 'privateKey', label: 'Private Key', type: 'textarea', placeholder: '-----BEGIN EC PRIVATE KEY-----\n...\n-----END EC PRIVATE KEY-----', help: 'The ECDSA private key in PEM format (starts with "-----BEGIN EC PRIVATE KEY-----"). Ed25519 keys and standard API secrets are not supported.' },
    ],
  },
  gemini: {
    title: 'Gemini API',
    description: 'Configure your Gemini API credentials. You can create API keys at https://exchange.gemini.com/settings/api',
    portalUrl: 'https://exchange.gemini.com/settings/api',
    portalLabel: 'Gemini API Settings',
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'text', placeholder: 'account-xxxxxxxx', help: 'Your Gemini account-level API key (starts with "account-"). Master keys are not supported.' },
      { key: 'apiSecret', label: 'API Secret', type: 'password', placeholder: '••••••••••••••••', help: 'Your Gemini API secret' },
    ],
  },
  cryptocom: {
    title: 'Crypto.com API',
    description: 'Configure your Crypto.com Exchange API credentials. To create a key, sign in at https://crypto.com/exchange, open Profile, then Manage Account, then API Management.',
    portalUrl: 'https://crypto.com/exchange',
    portalLabel: 'Crypto.com Exchange',
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'text', placeholder: 'your-api-key', help: 'Your Crypto.com API key' },
      { key: 'apiSecret', label: 'API Secret', type: 'password', placeholder: '••••••••••••••••', help: 'Your Crypto.com API secret' },
    ],
  },
}

const UNREADABLE_KEY_CODES = new Set(['KEYS_UNREADABLE', 'KEYS_CORRUPT'])

function KeysConfig({ exchange, funds = [], onSave, onDelete, onStatusRefresh }) {
  // Local edit state — what the operator is typing. The server never echoes back
  // secret values, so this always starts blank regardless of stored state.
  const [keys, setKeys] = useState({})
  const [saving, setSaving] = useState(false)
  const [writePending, setWritePending] = useState(false)
  const writePendingRef = useRef(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [confirmOverwrite, setConfirmOverwrite] = useState(false)
  // Preserved across inconclusive/transient retries (e.g. 503 after KEYS_CORRUPT)
  // until a definitive successful/recovered read clears it.
  const [knownUnreadable, setKnownUnreadable] = useState(null)
  // Set only after a confirmed delete; the focus move waits until the dialog has closed and the fields are enabled.
  const focusFirstFieldAfterDeleteRef = useRef(false)
  const notify = useNotify()
  const [showSecrets, setShowSecrets] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [expandedTestResult, setExpandedTestResult] = useState(null)
  const testDetailsId = useId()
  // Bumped whenever the keys under test change, so a test still in flight
  // cannot report on keys that are no longer the ones on screen or on disk.
  const [testRequest] = useState(createRequestOwner)
  // Live region announcements for accessibility
  const [statusAnnouncement, setStatusAnnouncement] = useState('')
  const [alertAnnouncement, setAlertAnnouncement] = useState('')

  const exchangeName = formatExchangeName(exchange)
  const connectionResult = getConnectionResult(testResult, exchangeName, exchange)
  const showTestDetails = expandedTestResult === testResult
  const config = EXCHANGE_FIELD_CONFIGS[exchange] || {
    title: `${exchangeName} API`,
    description: 'Configure your API credentials.',
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'text' },
      { key: 'apiSecret', label: 'API Secret', type: 'password' },
    ],
  }

  const fundPairs = funds.map(fund => fund.pair).filter(Boolean)
  const runningFunds = funds.filter(fund => fund.regimeRunning).length
  const pairList = fundPairs.join(', ')

  const keysUrl = `/api/${exchange}/keys`
  const { data: stored, loading, error: loadError, reload: reloadKeys } = useOwnedResource(async options => {
    const result = await apiGet(keysUrl, { ...options, allowEmpty: true })
    if (result.ok || result.status === 404) return { ok: true, data: result.ok ? result.data || {} : {} }
    if (UNREADABLE_KEY_CODES.has(result.data?.code)) {
      return {
        ok: false,
        error: {
          code: result.data.code,
          message: typeof result.data.error === 'string' && result.data.error.trim()
            ? result.data.error.trim()
            : 'Critical Mass could not read or parse the stored credential file on disk.',
        },
      }
    }
    return { ok: false, error: result.status === 0 ? result.error : 'Failed to load keys' }
  }, {
    key: keysUrl,
    onData: () => {
      setKnownUnreadable(prev => (prev?.exchange === exchange ? null : prev))
    },
  })
  const currentKeyFileError = loadError && typeof loadError === 'object' && UNREADABLE_KEY_CODES.has(loadError.code)
    ? loadError
    : null
  const preservedKeyFileError = knownUnreadable?.exchange === exchange ? knownUnreadable.error : null
  const keyFileError = currentKeyFileError || preservedKeyFileError
  const isUnreadableFile = Boolean(keyFileError)
  const genericLoadError = loadError && !currentKeyFileError ? String(loadError) : null
  const configured = Boolean(stored?.configured) && !isUnreadableFile
  const statusUnavailable = Boolean(genericLoadError && !stored && !isUnreadableFile)
  const fields = useMemo(
    () => (isUnreadableFile ? {} : (stored?.fields || {})),
    [isUnreadableFile, stored?.fields],
  )
  const createdAt = isUnreadableFile ? null : (stored?.createdAt || null)

  useEffect(() => {
    if (currentKeyFileError) {
      setKnownUnreadable({ exchange, error: currentKeyFileError })
    }
  }, [exchange, currentKeyFileError])

  const fetchKeys = () => {
    testRequest.invalidate()
    setTesting(false)
    setTestResult(null)
    onStatusRefresh?.()
    return reloadKeys()
  }

  useEffect(() => {
    setKeys({})
    setTestResult(null)
    setConfirmOverwrite(false)
    return () => testRequest.invalidate()
  }, [exchange, testRequest])

  // After a confirmed delete the Delete Keys button unmounts and the dialog's focus restore has no target,
  // so focus the first credential field once the dialog has closed and the fields are enabled again.
  useEffect(() => {
    if (confirmDelete || writePending || !focusFirstFieldAfterDeleteRef.current) return
    focusFirstFieldAfterDeleteRef.current = false
    const firstField = config.fields[0]
    if (firstField) document.getElementById(firstField.key)?.focus()
  }, [confirmDelete, writePending, config.fields])

  // Announce connection test results via live regions
  useEffect(() => {
    if (testResult === null) {
      // Clear announcements when testResult is reset (e.g., starting a new test)
      setStatusAnnouncement('')
      setAlertAnnouncement('')
    } else if (testResult) {
      const result = getConnectionResult(testResult, exchangeName, exchange)
      const announcement = [result.heading, result.details].filter(Boolean).join(' ')

      if (testResult.success) {
        setStatusAnnouncement(announcement)
        setAlertAnnouncement('')
      } else {
        setAlertAnnouncement(announcement)
        setStatusAnnouncement('')
      }
    }
  }, [testResult, exchangeName, exchange])

  const handleChange = (key, value) => {
    if (writePendingRef.current) return
    setKeys(prev => ({ ...prev, [key]: value }))
    testRequest.invalidate()
    setTesting(false)
    setTestResult(null)
  }

  const performSave = async ({ throwOnError = false, confirmOverwrite: explicitOverwrite = false } = {}) => {
    if (writePendingRef.current) return
    writePendingRef.current = true
    setWritePending(true)
    testRequest.invalidate()
    setTesting(false)
    setTestResult(null)
    const submittedKeys = { ...keys }
    const payload = explicitOverwrite ? { ...submittedKeys, confirmOverwrite: true } : submittedKeys
    setSaving(true)
    try {
      const result = await apiPut(`/api/${exchange}/keys`, payload, { allowEmpty: true })
      if (result.ok) {
        notify('success', 'API keys saved successfully!')
        await fetchKeys()
        setKeys(current => Object.keys(submittedKeys).every(key => current[key] === submittedKeys[key]) ? {} : current)
        onSave?.()
      } else if (
        !explicitOverwrite
        && result.status === 409
        && (UNREADABLE_KEY_CODES.has(result.data?.code) || result.data?.requiresOverwriteConfirmation)
      ) {
        setKnownUnreadable({
          exchange,
          error: {
            code: UNREADABLE_KEY_CODES.has(result.data?.code) ? result.data.code : 'KEYS_UNREADABLE',
            message: typeof result.data?.error === 'string' && result.data.error.trim()
              ? result.data.error.trim()
              : 'Critical Mass could not read or parse the stored credential file on disk.',
          },
        })
        setConfirmOverwrite(true)
      } else {
        const message = describeMutationFailure(result, 'Failed to save keys')
        if (throwOnError) throw new Error(message)
        notify('error', message)
      }
    } finally {
      writePendingRef.current = false
      setWritePending(false)
      setSaving(false)
    }
  }

  const handleSave = () => {
    if (writePendingRef.current) return
    if (isUnreadableFile) {
      setConfirmOverwrite(true)
      return
    }
    return performSave()
  }

  const handleTest = async () => {
    const generation = testRequest.claim()
    setTesting(true)
    setTestResult(null)
    const response = await apiPost(`/api/${exchange}/test-connection`, hasTypedKeys ? { keys } : undefined)
    if (!testRequest.owns(generation)) return
    setTesting(false)
    // A reply body (including success:false) is the server's own verdict; otherwise report the client's reason.
    const result = response.data ?? { success: false, error: response.error }
    setTestResult(result)
  }

  // Save requires every field to be freshly typed — the server never echoes stored
  // values back, so there's nothing to submit unless the operator supplies them all.
  const hasAllFields = config.fields.every(f => keys[f.key]?.trim())
  // Credentials exist whenever the server says so, regardless of what (if anything)
  // is currently typed in the form.
  const hasAnyKeys = configured
  // A partial draft must never silently fall back to the saved credentials.
  const hasTypedKeys = config.fields.some(f => keys[f.key]?.trim())
  const canTest = hasTypedKeys ? hasAllFields : configured
  const diffItems = useMemo(
    () => computeKeysDiffItems({
      exchange,
      exchangeName,
      fields: config.fields,
      storedFields: fields,
      draftKeys: keys,
    }),
    [exchange, exchangeName, config.fields, fields, keys],
  )
  useUnsavedChanges(hasTypedKeys || saving)

  const handleDiscard = () => {
    if (writePendingRef.current) return
    setKeys({})
    testRequest.invalidate()
    setTesting(false)
    setTestResult(null)
  }

  const handleDelete = async () => {
    if (writePendingRef.current) return
    writePendingRef.current = true
    setWritePending(true)
    try {
      const result = await apiDelete(`/api/${exchange}/keys`, { allowEmpty: true })
      if (!result.ok) {
        throw new Error(describeMutationFailure(result, 'Failed to delete keys'))
      }
      setKeys({})
      focusFirstFieldAfterDeleteRef.current = true
      notify('success', 'API keys deleted successfully!')
      await fetchKeys()
      onDelete?.()
    } finally {
      writePendingRef.current = false
      setWritePending(false)
    }
  }

  if (loading && !stored) {
    return (
      <div className="w-full space-y-6">
        <Card padding="p-0">
          <div className="px-6 py-4 border-b border-gray-700/80 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-medium text-white">{config.title}</h2>
          </div>
          <div className="p-6 flex items-center justify-center h-32">
            <LoadingState message="Loading keys..." />
          </div>
        </Card>
      </div>
    )
  }

  return (
    <div className="w-full space-y-6">
      {genericLoadError && (
        <RetryBanner
          message={genericLoadError}
          onRetry={fetchKeys}
          retrying={loading}
          disabled={writePending}
          touchTarget="always"
          className=""
        />
      )}

      {/* Live regions for screen reader announcements */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {statusAnnouncement}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="sr-only"
      >
        {alertAnnouncement}
      </div>

      <Card padding="p-0" border={hasTypedKeys ? 'border-amber-500/60' : 'border-gray-700'}>
        <div className="px-6 py-4 border-b border-gray-700/80 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-medium text-white">{config.title}</h2>
            {hasTypedKeys && (
              <StatusBadge tone="warning" appearance="soft" size="pill">
                Modified
              </StatusBadge>
            )}
          </div>
          <div className="flex items-center gap-4">
            <StatusBadge
              tone={isUnreadableFile ? 'closed' : statusUnavailable ? 'warning' : configured ? 'running' : 'muted'}
              appearance="soft"
            >
              {isUnreadableFile ? 'Unreadable file' : statusUnavailable ? 'Status unavailable' : configured ? 'Configured' : 'Not configured'}
            </StatusBadge>
            <Button
              onClick={() => setShowSecrets(!showSecrets)}
              variant="quiet" size="bare" className="gap-1.5"
            >
              {showSecrets ? (
                <>
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                  </svg>
                  Hide Secrets
                </>
              ) : (
                <>
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                  Show Secrets
                </>
              )}
            </Button>
          </div>
        </div>

        <div className="p-6">

        {isUnreadableFile && (
          <StatusAlert
            tone="error"
            variant="banner"
            className="mb-4 p-4 bg-red-950/40 border-red-700/60 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              <svg aria-hidden="true" className="w-5 h-5 text-red-400 shrink-0 mt-0.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-red-100">
                  Saved {exchangeName} key file is unreadable
                </h3>
                <p className="text-xs text-red-200 leading-relaxed max-w-4xl">
                  Critical Mass could not read or parse the stored credential file on disk. Check file permissions or inspect the saved file on the host, then retry. Saving new credentials below will ask for confirmation before overwriting the unreadable file.
                </p>
              </div>
            </div>
            <div className="shrink-0 self-end sm:self-center">
              <Button
                variant="danger"
                size="compact-xs"
                touchTarget="always"
                onClick={fetchKeys}
                loading={loading}
                loadingLabel="Checking…"
                disabled={writePending}
              >
                Retry Check
              </Button>
            </div>
          </StatusAlert>
        )}

        {config.notice && (
          <div className="mb-4 p-3.5 rounded-lg bg-amber-950/40 border border-amber-500/40 text-amber-200 text-xs leading-relaxed">
            <div className="font-semibold text-amber-100 flex items-center gap-1.5 mb-1 text-sm">
              <svg className="w-4 h-4 text-amber-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
              <span>Coinbase Advanced API Required</span>
            </div>
            <p className="mb-2 text-amber-200">{config.notice}</p>
            {config.portalUrl && (
              <a
                href={config.portalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center gap-1 text-amber-300 hover:text-white underline font-medium`}
              >
                Create API Key on {config.portalLabel || 'Portal'} →
              </a>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 text-sm text-gray-400 mb-1">
          <p>{config.description}</p>
          {!config.notice && config.portalUrl && (
            <a
              href={config.portalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={`min-h-11 ${TOUCH_TARGET_RESET} text-xs text-blue-400 hover:text-blue-300 underline shrink-0 inline-flex items-center gap-1`}
            >
              Open Settings →
            </a>
          )}
        </div>
        <p className="text-gray-400 text-sm mb-3">
          {fundPairs.length === 1
            ? `These keys are used by 1 ${exchangeName} fund: ${pairList}.`
            : fundPairs.length > 1
              ? `These keys are shared by all ${plural(fundPairs.length, `${exchangeName} fund`)}: ${pairList}.`
              : `These keys will be shared by all ${exchangeName} funds you create.`}
        </p>
        <p className="text-gray-400 text-xs mb-6">
          {configured && createdAt ? `Stored on ${formatDateTime(createdAt, 'local')}` : ' '}
        </p>

        <div className="space-y-4">
          {config.fields.map(field => {
            const isStored = Boolean(fields[field.key])
            const placeholder = isStored
              ? 'stored — enter a new value to replace'
              : field.placeholder
            return (
            <FormInput
              key={field.key}
              id={field.key}
              density="standard"
              autoComplete="off"
              spellCheck={false}
              multiline={field.type === 'textarea'}
              label={(
                <span className="inline-flex items-center gap-2">
                  {field.label}
                  {isStored && (
                    <StatusBadge tone="running" appearance="soft" size="compact" className="text-2xs font-medium">
                      configured
                    </StatusBadge>
                  )}
                </span>
              )}
              hint={field.help}
              type={field.type === 'password' && !showSecrets ? 'password' : 'text'}
              value={keys[field.key] || ''}
              disabled={writePending}
              onChange={(value) => handleChange(field.key, value)}
              placeholder={placeholder}
              {...(field.type === 'textarea' ? {
                controlClassName: 'font-mono text-sm resize-none',
                // The field starts blank (the server never echoes stored secrets), so it is always
                // editable; Show Secrets only controls the masking, where the browser supports it.
                style: showSecrets ? undefined : { WebkitTextSecurity: 'disc' },
                rows: 5,
              } : {})}
            />
            )
          })}
        </div>

        {/* Test Connection Result */}
        {testResult && (
          testResult.success ? (
            <div className="mt-4 p-3 rounded-lg bg-green-900/50 border border-green-700">
              <div className="font-medium text-green-200">
                {connectionResult.heading}
              </div>
              {connectionResult.details && (
                <div className="text-sm text-gray-300 mt-1">
                  {connectionResult.details}
                </div>
              )}
            </div>
          ) : (
            <StatusAlert
              tone="error"
              variant="banner"
              role="group"
              aria-label="Connection test result"
              className="mt-4"
              action={connectionResult.technicalDetail && (
                <Button
                  type="button"
                  variant="quiet-muted"
                  size="xs"
                  className="whitespace-nowrap shrink-0"
                  aria-expanded={showTestDetails}
                  aria-controls={testDetailsId}
                  onClick={() => setExpandedTestResult(open => (open === testResult ? null : testResult))}
                >
                  {showTestDetails ? 'Hide technical details' : 'Technical details'}
                </Button>
              )}
            >
              <div className="text-sm leading-snug">
                <span className="font-semibold text-red-100">{connectionResult.heading}</span>
                {connectionResult.details && (
                  <span className="text-red-200 ml-1.5">{connectionResult.details}</span>
                )}
              </div>
              {connectionResult.technicalDetail && showTestDetails && (
                <div
                  id={testDetailsId}
                  className="mt-2 rounded-sm border border-red-800/60 bg-gray-950/60 px-3 py-2 font-mono text-xs text-red-200 wrap-break-word"
                >
                  {connectionResult.technicalDetail}
                </div>
              )}
            </StatusAlert>
          )
        )}

        {/* Action Buttons */}
        <div className="mt-6 pt-4 border-t border-gray-700 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button
              onClick={handleTest}
              loading={testing}
              disabled={writePending || !canTest}
              aria-describedby={!canTest ? 'keys-test-hint' : undefined}
              variant="secondary" size="md" touchTarget="always" className="font-medium"
            >
              Test Connection
            </Button>
            {hasAnyKeys && (
              <Button
                onClick={() => setConfirmDelete(true)}
                disabled={writePending}
                variant="destructive" size="md" touchTarget="always" className="font-medium"
              >
                Delete Keys
              </Button>
            )}
          </div>
          {!canTest && !writePending ? (
            <p id="keys-test-hint" className="basis-full text-xs text-gray-400">
              {hasTypedKeys
                ? 'Enter all required credential fields to test new keys.'
                : isUnreadableFile
                  ? 'Fix the unreadable key file or enter credentials above to test connection.'
                  : statusUnavailable
                    ? 'Reload key status or enter credentials above to test connection.'
                    : 'Enter API credentials above to test connection.'}
            </p>
          ) : hasTypedKeys ? (
            <p className="basis-full text-xs text-gray-400">Tests the entered keys without saving.</p>
          ) : null}
        </div>

        {/* Overwrite Unreadable File Confirmation Modal */}
        {confirmOverwrite && (
          <DestructiveConfirmation
            id="overwrite-unreadable-keys"
            title={`Overwrite unreadable ${exchangeName} key file?`}
            cancelLabel="Cancel"
            confirmLabel={`Overwrite ${exchangeName} keys`}
            busyLabel="Saving…"
            onClose={() => setConfirmOverwrite(false)}
            onConfirm={() => performSave({ throwOnError: true, confirmOverwrite: true })}
          >
            An unreadable or corrupt {exchangeName} credential file currently exists on disk. Saving these new credentials will replace that file and cannot be undone. If you need to recover anything from the existing file, inspect or back it up on the host before continuing.
          </DestructiveConfirmation>
        )}

        {/* Delete Confirmation Modal */}
        {confirmDelete && (
          <DestructiveConfirmation
            id="delete-keys"
            title={`Delete ${exchangeName} API keys?`}
            cancelLabel="Keep keys"
            confirmLabel={`Delete ${exchangeName} keys`}
            busyLabel="Deleting…"
            onClose={() => setConfirmDelete(false)}
            onConfirm={handleDelete}
          >
            {fundPairs.length > 0
              ? `Every ${exchangeName} fund (${pairList}) uses these keys.`
              : `Any ${exchangeName} funds you create will use these keys.`}{' '}
            {runningFunds > 0 && `${plural(runningFunds, 'running fund')} will immediately fail to place, cancel or check orders until new keys are saved. `}
            {exchange === 'gemini' && 'If this key has "Requires Heartbeat" enabled, Gemini cancels its open orders about 5 minutes after heartbeats stop. '}
            Exchanges show the secret only once, so reconnecting usually means creating a new key.
          </DestructiveConfirmation>
        )}
        </div>
      </Card>

      {/* Security Warning */}
      <div className="p-4 bg-yellow-900/30 border border-yellow-700/50 rounded-lg text-yellow-200 text-sm">
        <p>
          <strong>Security Note:</strong> API keys are stored locally in the data directory. Never share your API secrets with anyone.
        </p>
        <ul className="mt-2 list-disc list-inside space-y-1">
          <li><strong>Coinbase:</strong> View + Trade (leave Transfer off).</li>
          <li><strong>Gemini:</strong> Account-level (&quot;Primary&quot;) key with the Trading role. If you enable &quot;Requires Heartbeat&quot;, Gemini cancels this key&apos;s open orders about 5 minutes after the last Gemini fund stops.</li>
          <li><strong>Crypto.com:</strong> Trade permission (leave withdrawals off).</li>
        </ul>
      </div>

      <StickySaveBar
        dirty={hasTypedKeys}
        saving={saving}
        disabled={writePending || !hasAllFields}
        discardDisabled={writePending}
        showDiscard={true}
        hint={!hasAllFields && !writePending ? 'Enter all required credential fields to save keys.' : undefined}
        diffItems={diffItems}
        onSave={handleSave}
        onDiscard={handleDiscard}
        saveLabel="Save Keys"
        touchTarget="always"
      />
    </div>
  )
}

export default KeysConfig
