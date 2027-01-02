import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import RetryBanner from '../ui/RetryBanner'
import StatusAlert from '../ui/StatusAlert'
import StatusBadge from '../ui/StatusBadge'
import LoadingState from '../ui/LoadingState'
import SettingsPageLayout from '../ui/SettingsPageLayout'
import Card from '../ui/Card'
import Button from '../ui/Button'
import { DurationInput, FormCheckbox, FormInput, FormSelect } from '../ui/FormControls'
import { useState, useEffect, useRef, useId } from 'react'
import ModalDialog from '../ui/ModalDialog'
import DestructiveConfirmation from '../ui/DestructiveConfirmation'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../../utils/apiClient'
import { formatHttpStatusError, formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { plural } from '../../utils/plural.mjs'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { Check } from '../icons'
import { useNotify } from '../useToast'
import { formatDurationBound, validateNumericField } from '../../utils/formValidation.mjs'

const PROVIDER_TYPES = { cli: 'CLI (unavailable)', api: 'API' }
// Matches the server's Timeout bounds in src/ai/provider-store.js.
const TIMEOUT_RULE = { min: 1000, max: 600000, integer: true, noun: 'duration', formatValue: formatDurationBound }
const DEFAULT_MODEL_HINT = 'Required for Sentinel AI classification; default fallback for UpDown Vision.'
const REDACTED_SECRET = '[REDACTED]'
const endpointOrigin = (endpoint) => {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return null
  try {
    const parsed = new URL(endpoint.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
  } catch { return null }
}
// Delete confirmation copy. A default is the stored activeProvider, which can be a
// disabled or CLI record; the features run only on an enabled API provider.
const FEATURES_STOP = 'Sentinel AI classification and UpDown Vision will stop until another enabled API provider is set up.'
const FEATURES_NEED = 'Sentinel AI classification and UpDown Vision need an enabled API provider to run.'
function deleteProviderMessage(provider, providers, defaultId) {
  const { name } = provider
  const isDefault = provider.id === defaultId
  const wasServing = provider.type === 'api' && Boolean(provider.enabled)
  const hasOtherEnabledApi = providers.some(p => p.id !== provider.id && p.type === 'api' && p.enabled)
  if (isDefault) {
    return hasOtherEnabledApi
      ? `This is your default provider. Removing ${name} deletes its saved settings and any API key from Critical Mass, and another enabled API provider will become the default. This can't be undone.`
      : `This is your default provider. Removing ${name} deletes its saved settings and any API key from Critical Mass. ${wasServing ? FEATURES_STOP : FEATURES_NEED} This can't be undone.`
  }
  if (wasServing && !hasOtherEnabledApi) {
    return `This removes ${name} and any saved API key from Critical Mass. ${FEATURES_STOP} This can't be undone.`
  }
  return `This removes ${name} and any saved API key from Critical Mass. Your default provider is unchanged. This can't be undone.`
}

// Local endpoints (Ollama, LM Studio) authenticate with no key, so only a remote one shows "No key".
// The whole 127.0.0.0/8 block is loopback, not only 127.0.0.1.
const isLocalEndpoint = (endpoint) => {
  try {
    const host = new URL(endpoint).hostname
    return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  } catch { return false }
}

// Distinguishes a failed read from a legitimately empty one: resolves to
// { data } on success, or { error } for a network failure, non-OK status or an
// unreadable body, so callers never render a failure as "nothing configured".
async function readJson(url, label, signal) {
  const result = await apiGet(url, { signal }).catch(error => ({ ok: false, status: 0, error: error.message }))
  if (result.ok) return { data: result.data }
  if (result.status === 0) return { error: `Could not load ${label}: the server is unreachable.` }
  if (result.data === null) {
    return {
      error: result.status < 400
        ? `Could not load ${label}: the response was unreadable.`
        : formatHttpStatusError(result.status, { prefix: `Could not load ${label}` }),
    }
  }
  const rawReason = typeof result.data.error === 'string' && result.data.error.trim()
    ? formatOperatorErrorText(result.data.error)
    : ''
  return {
    error: rawReason
      ? `Could not load ${label}: ${rawReason}`
      : formatHttpStatusError(result.status, { prefix: `Could not load ${label}` }),
  }
}

// Owned-resource sources: a failed read keeps the last good list and reports the
// failure instead of replacing it with an empty one.
async function readProviders({ signal }) {
  const { data, error } = await readJson('/api/providers', 'providers', signal)
  return data ? { ok: true, data } : { ok: false, error }
}

async function readSamples({ signal }) {
  const { data, error } = await readJson('/api/providers/samples', 'sample providers', signal)
  return data
    ? { ok: true, data: (Array.isArray(data.providers) ? data.providers : []).filter(provider => provider.type === 'api') }
    : { ok: false, error }
}

// Throws the operator-facing reason when a provider write was not accepted.
function requireAccepted(result) {
  if (result.ok) return
  throw new Error(describeMutationFailure(result))
}

export default function AIProviders() {
  const [activeProviderId, setActiveProviderId] = useState(null)
  const [showForm, setShowForm] = useState(false)
  const [editingProvider, setEditingProvider] = useState(null)
  const [deleteProvider, setDeleteProvider] = useState(null)
  const [testResults, setTestResults] = useState({})
  const notify = useNotify()
  const [showSamples, setShowSamples] = useState(false)
  const { isLocked, hasLock, isBusy, hasBusy, runLocked } = useMutationLocks()
  const testOwnersRef = useRef(new Map())
  const idPrefix = useId()
  const controlId = (control, id = '') => `${idPrefix}-${control}-${id}`
  const findControl = (control, id) => document.getElementById(controlId(control, id))
  // The same control on the next remaining item, else on the closest previous one.
  const findNeighborControl = (items, id, control) => {
    const index = items.findIndex(item => item.id === id)
    return [...items.slice(index + 1), ...items.slice(0, index).reverse()]
      .map(item => findControl(control, item.id))
      .find(Boolean)
  }
  // Set by a successful action that removes its own button; applied once that
  // button has left the page.
  const focusRequestRef = useRef(null)
  const focusAfterRemoval = (trigger, findTarget) => {
    // Another action can finish before the next render; the request for the
    // button that holds focus wins.
    const pending = focusRequestRef.current?.trigger
    if (pending && pending === document.activeElement) return
    focusRequestRef.current = { trigger, findTarget }
  }

  useEffect(() => {
    const request = focusRequestRef.current
    // The page behind an open dialog is inert and cannot take focus.
    if (!request || deleteProvider || request.trigger?.isConnected) return
    focusRequestRef.current = null
    // Focus anywhere but <body> means the operator has moved on.
    if (document.activeElement === document.body) request.findTarget()?.focus()
  })

  const getTestOwner = (id) => {
    let owner = testOwnersRef.current.get(id)
    if (!owner) {
      owner = createRequestOwner()
      testOwnersRef.current.set(id, owner)
    }
    return owner
  }

  const invalidateProviderTest = (id, { remove = false } = {}) => {
    const owner = testOwnersRef.current.get(id)
    owner?.invalidate()
    if (remove) testOwnersRef.current.delete(id)
    setTestResults(prev => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const invalidateAllProviderTests = () => {
    for (const owner of testOwnersRef.current.values()) {
      owner.invalidate()
    }
    testOwnersRef.current.clear()
    setTestResults({})
  }

  useEffect(() => () => {
    for (const owner of testOwnersRef.current.values()) {
      owner.invalidate()
    }
    testOwnersRef.current.clear()
  }, [])

  const { data: providerData, error: providersError, reload: loadData } = useOwnedResource(readProviders, {
    onData: data => {
      const loaded = Array.isArray(data.providers) ? data.providers : []
      const loadedIds = new Set(loaded.map(provider => provider.id))
      for (const id of [...testOwnersRef.current.keys()]) {
        if (!loadedIds.has(id)) {
          invalidateProviderTest(id, { remove: true })
        }
      }
      setActiveProviderId(loaded.some(provider => provider.id === data.activeProvider && provider.type === 'api' && provider.enabled) ? data.activeProvider : null)
    },
  })
  const handleReloadProviders = () => {
    invalidateAllProviderTests()
    return loadData()
  }
  const providersLoaded = providerData != null
  const providers = Array.isArray(providerData?.providers) ? providerData.providers : []
  const {
    data: samplesData, error: samplesError, loading: loadingSamples, reload: reloadSamples, setData: setSamples,
  } = useOwnedResource(readSamples, { enabled: showSamples })
  const sampleProviders = samplesData ?? []

  const handleSetActive = async (id, trigger) => {
    await runMutation('active', () => apiPut('/api/providers/active', { id }, { allowEmpty: true }), () => {
      focusAfterRemoval(trigger, () => findControl('edit', id))
      setActiveProviderId(id)
    })
  }

  const runMutation = async (key, request, onSuccess, onFailure) => {
    await runLocked(key, async () => {
      try {
        requireAccepted(await request())
        onSuccess?.()
      } catch (error) {
        notify('error', formatOperatorErrorText(error?.message || 'The change could not be saved. Please try again.'))
        onFailure?.(error)
      }
    })
  }

  const isCurrentTestOwner = (id, owner, generation) => (
    testOwnersRef.current.get(id) === owner && owner.owns(generation)
  )

  const handleTest = async (id) => {
    const owner = getTestOwner(id)
    const generation = owner.claim()
    const signal = owner.getSignal()
    setTestResults(prev => ({ ...prev, [id]: { testing: true } }))
    try {
      const result = await apiPost(`/api/providers/${id}/test`, undefined, { signal })
      if (!isCurrentTestOwner(id, owner, generation)) return
      setTestResults(prev => ({
        ...prev,
        [id]: result.data && typeof result.data === 'object'
          ? { ...result.data, ...(result.data.error ? { error: formatOperatorErrorText(result.data.error) } : {}) }
          : { success: false, error: describeMutationFailure(result, 'Provider test failed') },
      }))
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted || !isCurrentTestOwner(id, owner, generation)) return
      setTestResults(prev => ({
        ...prev,
        [id]: { success: false, error: formatOperatorErrorText(err?.message || 'Provider test failed') },
      }))
    } finally {
      if (isCurrentTestOwner(id, owner, generation)) {
        setTestResults(prev => {
          if (!prev[id]?.testing) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
      }
    }
  }

  const handleDelete = async (provider) => {
    const key = `delete:${provider.id}`
    await runLocked(key, async () => {
      invalidateProviderTest(provider.id)
      requireAccepted(await apiDelete(`/api/providers/${provider.id}`, { allowEmpty: true }))
      invalidateProviderTest(provider.id, { remove: true })
      const trigger = findControl('delete', provider.id)
      await loadData()
      // Requested after the reload, so an action finishing during it cannot take over.
      focusAfterRemoval(trigger, () => (
        findNeighborControl(providers, provider.id, 'edit') ?? findControl('add-provider')
      ))
    }, {
      onLocked: () => {
        throw new Error('This provider is already being deleted.')
      },
    })
  }

  const handleToggleEnabled = async (provider) => {
    await runMutation(`enabled:${provider.id}`, () => {
      invalidateProviderTest(provider.id)
      return apiPut(`/api/providers/${provider.id}`, { ...provider, enabled: !provider.enabled }, { allowEmpty: true })
    }, loadData)
  }

  const handleRefreshModels = async (id) => {
    const name = providers.find(p => p.id === id)?.name || 'Provider'
    await runMutation(`refresh:${id}`, () => apiPost(`/api/providers/${id}/refresh-models`, undefined, { allowEmpty: true }), () => {
      notify('success', `${name} models refreshed.`)
      loadData()
    })
  }

  // Opening the list reads it; clicking again while it is open reads it again.
  const handleLoadSamples = () => {
    if (loadingSamples) return
    if (showSamples) reloadSamples()
    else setShowSamples(true)
  }

  // Load Samples stays mounted, so it can take focus before the panel unmounts.
  const handleCloseSamples = () => {
    findControl('load-samples')?.focus()
    setShowSamples(false)
  }

  const handleAddSample = async (provider, trigger) => {
    if (provider.type !== 'api') return
    if (isLocked('sample-all')) return
    await runMutation(`sample:${provider.id}`, () => apiPost('/api/providers', provider, { allowEmpty: true }), () => {
      focusAfterRemoval(trigger, () => (
        findNeighborControl(sampleProviders, provider.id, 'add') ?? findControl('load-samples')
      ))
      setSamples(prev => (prev ?? []).filter(p => p.id !== provider.id))
      loadData()
    })
  }

  const handleAddAllSamples = async (trigger) => {
    if (hasLock(key => key.startsWith('sample:'))) return
    let addedAny = false
    await runMutation('sample-all', async () => {
      for (const provider of sampleProviders.filter(sample => sample.type === 'api')) {
        requireAccepted(await apiPost('/api/providers', provider, { allowEmpty: true }))
        addedAny = true
        setSamples(prev => (prev ?? []).filter(sample => sample.id !== provider.id))
      }
      return { ok: true }
    }, () => {
      focusAfterRemoval(trigger, () => findControl('load-samples'))
      setSamples([])
      loadData()
    }, () => { if (addedAny) loadData() })
  }

  if (!providersLoaded && !providersError) {
    return (
      <SettingsPageLayout title="AI Providers">
        <LoadingState message="Loading providers..." className="flex items-center justify-center h-64" />
      </SettingsPageLayout>
    )
  }

  return (
    <SettingsPageLayout
      title="AI Providers"
      actions={<>
        <Button id={controlId('load-samples')} variant="secondary" onClick={handleLoadSamples} loading={loadingSamples}>
          {loadingSamples ? 'Loading...' : 'Load Samples'}
        </Button>
        <Button id={controlId('add-provider')} variant="primary" onClick={() => { setEditingProvider(null); setShowForm(true) }}>
          Add Provider
        </Button>
      </>}
    >
      {deleteProvider && (
        <DestructiveConfirmation
          title={`Delete provider "${deleteProvider.name}"?`}
          confirmLabel="Delete provider"
          onClose={() => setDeleteProvider(null)}
          onConfirm={() => handleDelete(deleteProvider)}
        >
          {deleteProviderMessage(deleteProvider, providers, providerData?.activeProvider)}
        </DestructiveConfirmation>
      )}


      {/* Sample Providers */}
      {showSamples && sampleProviders.length > 0 && (
        <Card className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-white">Available Sample Providers</h2>
            <div className="flex gap-2">
              <Button
                variant="success"
                onClick={e => handleAddAllSamples(e.currentTarget)}
                loading={isBusy('sample-all')}
                disabled={hasBusy(key => key.startsWith('sample:'))}
              >
                {`Add All (${sampleProviders.length})`}
              </Button>
              <Button variant="quiet" size="compact" onClick={handleCloseSamples}>
                Close
              </Button>
            </div>
          </div>
          <div className="grid gap-3">
            {sampleProviders.map(sp => (
              <div key={sp.id} className="bg-gray-900 border border-gray-700 rounded-lg p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-white font-medium">{sp.name}</span>
                    <StatusBadge tone="dryRun" appearance="soft">
                      {PROVIDER_TYPES[sp.type] || sp.type}
                    </StatusBadge>
                  </div>
                  <div className="text-sm text-gray-400 mt-1 space-y-0.5">
                    {sp.type === 'api' && (
                      <p className="wrap-break-word">Endpoint: <code className="text-gray-300 break-all">{sp.endpoint}</code></p>
                    )}
                    {sp.models?.length > 0 && (
                      <p className="text-xs">Models: {sp.models.join(', ')}</p>
                    )}
                  </div>
                </div>
                <Button
                  id={controlId('add', sp.id)}
                  aria-label={`Add ${sp.name}`}
                  className="shrink-0"
                  onClick={e => handleAddSample(sp, e.currentTarget)}
                  loading={isBusy(`sample:${sp.id}`)}
                  disabled={isBusy('sample-all')}
                >
                  Add
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {showSamples && samplesError && (
        <RetryBanner
          retrying={loadingSamples}
          variant="page"
          className="bg-gray-800 border border-gray-700 rounded-lg p-4"
          message={samplesError}
          onRetry={handleLoadSamples}
          size="compact"
          actions={<Button variant="quiet" size="compact" onClick={handleCloseSamples}>Close</Button>}
        />
      )}

      {showSamples && !samplesError && sampleProviders.length === 0 && !loadingSamples && (
        <Card className="text-center">
          <p className="text-gray-400">No supported API sample providers are available.</p>
          <Button variant="link" size="compact" className="mt-2" onClick={handleCloseSamples}>Close</Button>
        </Card>
      )}

      {providersError && (
        <RetryBanner
          variant="inline"
          className="sm:flex-row sm:items-center"
          message={providersLoaded ? `${providersError} Showing the last loaded providers.` : providersError}
          onRetry={handleReloadProviders}
          size="compact"
        />
      )}

      {/* Provider List */}
      <div className="grid gap-4">
        {providers.map(provider => (
          <Card
            key={provider.id}
            border={provider.id === activeProviderId ? 'border-indigo-500' : 'border-gray-700'}
          >
            <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
              <div className="flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg font-semibold text-white">{provider.name}</h2>
                  <StatusBadge tone={provider.type === 'cli' ? 'info' : 'dryRun'} appearance="soft">
                    {PROVIDER_TYPES[provider.type] || provider.type}
                  </StatusBadge>
                  {provider.id === activeProviderId && (
                    <StatusBadge tone="indigo" appearance="soft">DEFAULT</StatusBadge>
                  )}
                  {provider.type === 'cli' && (
                    <StatusBadge tone="draining" appearance="soft">UNAVAILABLE</StatusBadge>
                  )}
                  {provider.type === 'api' && !provider.enabled && (
                    <StatusBadge tone="stopped" appearance="soft">DISABLED</StatusBadge>
                  )}
                  {provider.type === 'api' && !provider.apiKey && !isLocalEndpoint(provider.endpoint) && (
                    <StatusBadge tone="closed" appearance="soft">No key</StatusBadge>
                  )}
                </div>

                <div className="mt-2 text-sm text-gray-400 space-y-1">
                  {provider.type === 'cli' && (
                    <p role="status">CLI providers are unsupported and cannot be tested, enabled, or used to run prompts. Edit this provider to convert it to an API configuration, or delete it.</p>
                  )}
                  {provider.type === 'api' && (
                    <p className="wrap-break-word">Endpoint: <code className="text-gray-300 break-all">{provider.endpoint}</code></p>
                  )}
                  {provider.models?.length > 0 && (
                    <p>Models: {provider.models.slice(0, 3).join(', ')}{provider.models.length > 3 ? ` +${provider.models.length - 3}` : ''}</p>
                  )}
                  {provider.defaultModel && (
                    <p className="wrap-break-word">Default: <code className="text-gray-300 break-all">{provider.defaultModel}</code></p>
                  )}
                </div>

                {testResults[provider.id] && !testResults[provider.id].testing && (
                  <StatusAlert
                    tone={testResults[provider.id].success ? 'success' : 'error'}
                    variant="inline"
                    className="mt-2 text-sm"
                  >
                    {testResults[provider.id].success
                      ? `Available${testResults[provider.id].version ? ` (${testResults[provider.id].version})` : ''}`
                      : `${testResults[provider.id].error}`
                    }
                  </StatusAlert>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {provider.type === 'api' && (
                  <Button
                    variant="secondary"
                    size="compact"
                    aria-label={`Test ${provider.name}`}
                    onClick={() => handleTest(provider.id)}
                    loading={Boolean(testResults[provider.id]?.testing)}
                  >
                    Test
                  </Button>
                )}

                {provider.type === 'api' && (
                  <Button
                    variant="secondary"
                    size="compact"
                    aria-label={`Refresh models for ${provider.name}`}
                    onClick={() => handleRefreshModels(provider.id)}
                    loading={isBusy(`refresh:${provider.id}`)}
                  >
                    Refresh
                  </Button>
                )}

                {provider.type === 'api' && (
                  <Button
                    variant={provider.enabled ? 'soft-warning' : 'soft-success'}
                    size="compact"
                    aria-label={`${provider.enabled ? 'Disable' : 'Enable'} ${provider.name}`}
                    onClick={() => handleToggleEnabled(provider)}
                    loading={isBusy(`enabled:${provider.id}`)}
                  >
                    {provider.enabled ? 'Disable' : 'Enable'}
                  </Button>
                )}

                {provider.type === 'api' && provider.id !== activeProviderId && provider.enabled && (
                  <Button
                    variant="soft-info"
                    size="compact"
                    aria-label={`Set Default for ${provider.name}`}
                    onClick={e => handleSetActive(provider.id, e.currentTarget)}
                    loading={isBusy('active')}
                  >
                    Set Default
                  </Button>
                )}

                <Button
                  id={controlId('edit', provider.id)}
                  aria-label={`Edit ${provider.name}`}
                  variant="secondary"
                  size="compact"
                  onClick={() => { setEditingProvider(provider); setShowForm(true) }}
                >
                  Edit
                </Button>

                <Button
                  variant="soft-danger"
                  size="compact"
                  aria-label={`Delete ${provider.name}`}
                  id={controlId('delete', provider.id)}
                  onClick={() => setDeleteProvider(provider)}
                  loading={isBusy(`delete:${provider.id}`)}
                >
                  Delete
                </Button>
              </div>
            </div>
          </Card>
        ))}

        {providersLoaded && providers.length === 0 && (
          <div className="bg-gray-800 border border-gray-700 rounded-xl p-8 text-center max-w-xl mx-auto">
            <p className="text-base font-medium text-white">No providers configured.</p>
            <p className="text-sm text-gray-400 mt-2">
              Configured providers power <span className="text-gray-200">Sentinel AI classification</span> and <span className="text-gray-200">UpDown Vision</span>. Add an API provider above or load sample presets to enable these features.
            </p>
            <Button variant="secondary" className="mt-5" onClick={handleLoadSamples} loading={loadingSamples}>
              Load Sample Providers
            </Button>
          </div>
        )}
      </div>

      {/* Provider Form Modal */}
      {showForm && (
        <ProviderForm
          provider={editingProvider}
          onClose={() => { setShowForm(false); setEditingProvider(null) }}
          onBeforeSave={(providerId) => invalidateProviderTest(providerId)}
          onSave={(providerId) => {
            if (providerId) invalidateProviderTest(providerId)
            setShowForm(false)
            setEditingProvider(null)
            loadData()
          }}
        />
      )}
    </SettingsPageLayout>
  )
  }

function ProviderForm({ provider, onClose, onBeforeSave, onSave }) {
  const [pending, setPending] = useState(false)
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState(null)
  const [error, setError] = useState('')
  const pendingLock = useRef(false)
  const probeOwnerRef = useRef(null)
  if (!probeOwnerRef.current) probeOwnerRef.current = createRequestOwner()
  useEffect(() => () => probeOwnerRef.current.invalidate(), [])
  const invalidateProbe = () => {
    probeOwnerRef.current.invalidate()
    setProbing(false)
    setProbeResult(null)
  }
  // Null when the stored endpoint is missing or unparseable; any valid endpoint then counts as a change.
  const originalOrigin = endpointOrigin(provider?.endpoint)
  const hadSavedKey = provider?.apiKey === REDACTED_SECRET
  const [keyClearedForOriginChange, setKeyClearedForOriginChange] = useState(false)
  const [formData, setFormData] = useState({
    name: provider?.name || '',
    type: 'api',
    endpoint: provider?.endpoint || '',
    apiKey: provider?.apiKey || '',
    models: provider?.models || [],
    defaultModel: provider?.defaultModel || '',
    timeout: provider?.timeout || 300000,
    enabled: provider?.enabled !== false
  })
  const currentOrigin = endpointOrigin(formData.endpoint)
  const originChanged = Boolean(hadSavedKey && currentOrigin && currentOrigin !== originalOrigin)

  const handleEndpointChange = (endpoint) => {
    invalidateProbe()
    const nextOrigin = endpointOrigin(endpoint)
    const changedOrigin = Boolean(hadSavedKey && nextOrigin && nextOrigin !== originalOrigin)
    if (changedOrigin && formData.apiKey === REDACTED_SECRET) {
      setKeyClearedForOriginChange(true)
      setFormData(prev => ({ ...prev, endpoint, apiKey: '' }))
      return
    }
    if (!changedOrigin && keyClearedForOriginChange && nextOrigin === originalOrigin && formData.apiKey === '') {
      setKeyClearedForOriginChange(false)
      setFormData(prev => ({ ...prev, endpoint, apiKey: REDACTED_SECRET }))
      return
    }
    setFormData(prev => ({ ...prev, endpoint }))
  }

  // Local state for textarea input to avoid premature parsing on each keystroke
  const [modelsText, setModelsText] = useState((provider?.models || []).join(', '))

  // Sync modelsText when provider changes (e.g., switching between providers in modal)
  useEffect(() => {
    setModelsText((provider?.models || []).join(', '))
  }, [provider?.id, provider?.models])

  const availableModels = formData.models || []

  const parseModelsText = (text) => {
    return text.split(',').map(m => m.trim()).filter(Boolean)
  }

  const handleModelsBlur = () => {
    const models = parseModelsText(modelsText)
    setFormData(prev => ({ ...prev, models }))
  }

  const handleProbe = async () => {
    if (pendingLock.current || !formData.endpoint.trim()) return
    const owner = probeOwnerRef.current
    const generation = owner.claim()
    const signal = owner.getSignal()
    setProbing(true)
    setProbeResult(null)
    const payload = {
      endpoint: formData.endpoint,
      apiKey: formData.apiKey,
      ...(provider?.id ? { providerId: provider.id } : {}),
    }
    try {
      const result = await apiPost('/api/providers/probe', payload, { signal })
      if (probeOwnerRef.current !== owner || !owner.owns(generation)) return
      if (result.ok && result.data?.success) {
        const models = Array.isArray(result.data.models) ? result.data.models : []
        if (models.length > 0) {
          setModelsText(models.join(', '))
          setFormData(prev => ({
            ...prev,
            models,
            defaultModel: prev.defaultModel || models[0],
          }))
        }
        setProbeResult({ success: true, count: models.length })
        return
      }
      const rawError = result.data?.error
      const message = typeof rawError === 'string' && rawError.trim()
        ? formatOperatorErrorText(rawError)
        : describeMutationFailure(result, 'Connection test failed')
      setProbeResult({ success: false, error: message })
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted || probeOwnerRef.current !== owner || !owner.owns(generation)) return
      setProbeResult({
        success: false,
        error: formatOperatorErrorText(err?.message || 'Connection test failed'),
      })
    } finally {
      if (probeOwnerRef.current === owner && owner.owns(generation)) {
        setProbing(false)
      }
    }
  }

  const timeoutError = validateNumericField(formData.timeout, TIMEOUT_RULE)

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (timeoutError || pendingLock.current) return
    probeOwnerRef.current.invalidate()
    setProbing(false)
    pendingLock.current = true
    setPending(true)
    setError('')
    // Parse modelsText in case the user hasn't blurred from the textarea yet
    const models = parseModelsText(modelsText)
    const data = {
      ...formData,
      models,
      timeout: formData.timeout
    }

    try {
      if (provider?.id) onBeforeSave?.(provider.id)
      requireAccepted(provider
        ? await apiPut(`/api/providers/${provider.id}`, data, { allowEmpty: true })
        : await apiPost('/api/providers', data, { allowEmpty: true }))
      onSave(provider?.id)
    } catch (submitError) {
      setError(formatOperatorErrorText(submitError?.message || 'The provider could not be saved. Please try again.'))
    } finally {
      pendingLock.current = false
      setPending(false)
    }
  }

  const initialName = provider?.name || ''
  const initialEndpoint = provider?.endpoint || ''
  const initialApiKey = provider?.apiKey || ''
  const initialModelsText = (provider?.models || []).join(', ')
  const initialDefaultModel = provider?.defaultModel || ''
  const initialTimeout = provider?.timeout || 300000
  const initialEnabled = provider?.enabled !== false
  const isDirty = (
    formData.name !== initialName ||
    formData.endpoint !== initialEndpoint ||
    formData.apiKey !== initialApiKey ||
    modelsText !== initialModelsText ||
    formData.defaultModel !== initialDefaultModel ||
    formData.timeout !== initialTimeout ||
    formData.enabled !== initialEnabled
  )

  const formId = useId()
  const nameInputId = useId()
  const headingId = useId()
  const endpointInputId = useId()
  const apiKeyInputId = useId()
  const availableModelsId = useId()
  const defaultModelId = useId()

  return (
    <ModalDialog
      onClose={onClose}
      dismissible={!pending}
      dirty={isDirty}
      labelledBy={headingId}
      maxWidthClassName="max-w-lg"
      header={(
        <>
          <h2 id={headingId} className="text-lg font-bold text-white">
            {provider ? 'Edit Provider' : 'Add Provider'}
          </h2>
          {provider?.type === 'cli' && (
            <p role="status" className="mt-2 text-sm text-yellow-300">
              This legacy CLI provider is unavailable. Enter an API endpoint and save to convert it, or cancel and delete it.
            </p>
          )}
        </>
      )}
      footer={(
        <div className="flex justify-end gap-3">
          <Button variant="quiet" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={formId} loading={pending}>
            {provider ? 'Save' : 'Create'}
          </Button>
        </div>
      )}
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
          {error && <StatusAlert tone="error" variant="inline" className="text-sm">{error}</StatusAlert>}
          <FormInput
            id={nameInputId}
            density="standard"
            label="Name *"
            autoFocus
            data-dialog-initial-focus
            type="text"
            value={formData.name}
            onChange={(name) => setFormData(prev => ({ ...prev, name }))}
            required
          />
          <FormInput
            id={endpointInputId}
            density="standard"
            label="Endpoint *"
            type="url"
            value={formData.endpoint}
            onChange={handleEndpointChange}
            placeholder="http://localhost:1234/v1"
            required={formData.type === 'api'}
          />
          <FormInput
            id={apiKeyInputId}
            density="standard"
            label="API Key"
            hint={originChanged ? 'Endpoint origin changed. Enter a new API key for this host, or leave blank to clear it.' : undefined}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={formData.apiKey}
            onChange={(apiKey) => {
              invalidateProbe()
              setKeyClearedForOriginChange(false)
              setFormData(prev => ({ ...prev, apiKey }))
            }}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="secondary"
              size="compact"
              onClick={handleProbe}
              loading={probing}
              disabled={pending || !formData.endpoint.trim()}
            >
              Test &amp; Load Models
            </Button>
            {probeResult?.success && (
              <StatusAlert
                tone="success"
                variant="banner"
                size="compact"
                className="inline-flex items-center gap-1.5"
              >
                <Check size={14} className="shrink-0" aria-hidden="true" />
                <span>
                  {probeResult.count > 0
                    ? `Connected — ${plural(probeResult.count, 'model')} loaded`
                    : 'Connected — no models returned'}
                </span>
              </StatusAlert>
            )}
            {probeResult && !probeResult.success && (
              <StatusAlert
                tone="error"
                variant="banner"
                size="compact"
                className="w-full"
              >
                {probeResult.error}
              </StatusAlert>
            )}
          </div>
          <FormInput
            id={availableModelsId}
            density="standard"
            multiline
            label="Available Models"
            value={modelsText}
            onChange={setModelsText}
            onBlur={handleModelsBlur}
            placeholder="model-1, model-2, model-3"
            rows={2}
            controlClassName="resize-none"
          />
          {availableModels.length > 0 ? (
            <FormSelect
              id={defaultModelId}
              density="standard"
              label="Default Model"
              hint={DEFAULT_MODEL_HINT}
              value={formData.defaultModel}
              onChange={(defaultModel) => setFormData(prev => ({ ...prev, defaultModel }))}
              options={[
                { value: '', label: 'None' },
                // Without its own option the select shows None and can't fire a change to clear it.
                ...(formData.defaultModel && !availableModels.includes(formData.defaultModel)
                  ? [{ value: formData.defaultModel, label: `${formData.defaultModel} (not in model list)` }]
                  : []),
                ...availableModels.map(m => ({ value: m, label: m })),
              ]}
            />
          ) : (
            <FormInput
              id={defaultModelId}
              density="standard"
              label="Default Model"
              hint={DEFAULT_MODEL_HINT}
              type="text"
              value={formData.defaultModel}
              onChange={(defaultModel) => setFormData(prev => ({ ...prev, defaultModel }))}
              placeholder="claude-sonnet-4-6"
            />
          )}
          <DurationInput
            density="standard"
            label="Timeout"
            hint="Used for UpDown screenshot analysis (1 s–10 min)."
            error={timeoutError}
            value={formData.timeout}
            onChange={(timeout) => setFormData(prev => ({ ...prev, timeout }))}
          />

          <FormCheckbox
            label="Enabled"
            checked={formData.enabled}
            onChange={(enabled) => setFormData(prev => ({ ...prev, enabled }))}
          />
        </form>
    </ModalDialog>
  )
}
