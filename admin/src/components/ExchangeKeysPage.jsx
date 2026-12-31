import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from '../lib/routerContext'
import { apiGet } from '../utils/apiClient'
import { loadAddFundDraft } from '../utils/addFundDraft.mjs'
import { parseSetupReturn } from '../utils/setupReturn.mjs'
import { formatExchangeName } from './exchangeStyles'
import KeysConfig from './KeysConfig'
import SettingsPageLayout from './ui/SettingsPageLayout'
import WorkspaceTabs from './ui/WorkspaceTabs'
import SetupReturnBanner from './shell/SetupReturnBanner'

const SUPPORTED_EXCHANGES = ['coinbase', 'gemini', 'cryptocom']

function resolveSelectedExchange(pathname) {
  const parts = pathname.split('/').filter(Boolean)
  const candidate = parts[1]?.toLowerCase()
  if (candidate && SUPPORTED_EXCHANGES.includes(candidate)) return candidate
  return SUPPORTED_EXCHANGES[0]
}

function isUnreadableKeyCode(code) {
  return code === 'KEYS_UNREADABLE' || code === 'KEYS_CORRUPT'
}

function getExchangeBadge(status) {
  if (!status || status.loading) return { label: 'Checking…', tone: 'muted' }
  if (status.unreadable) return { label: 'Unreadable file', tone: 'closed' }
  if (status.error) return { label: 'Unavailable', tone: 'warning' }
  if (status.configured) return { label: 'Configured', tone: 'running' }
  return { label: 'Not configured', tone: 'muted' }
}

export default function ExchangeKeysPage({ funds = [], onSave }) {
  const location = useLocation()
  const selectedExchange = resolveSelectedExchange(location.pathname)
  const parsedReturn = parseSetupReturn(location.search)
  const pendingDraft = parsedReturn?.mode === 'add-fund'
    ? loadAddFundDraft({ expectedReturnTo: parsedReturn.returnTo })
    : null
  const returnContext = parsedReturn?.mode === 'add-fund'
    ? pendingDraft
      ? {
          ...parsedReturn,
          exchange: pendingDraft.exchange || selectedExchange,
          pair: pendingDraft.pair || '',
        }
      : null
    : parsedReturn
  const [saved, setSaved] = useState(false)
  const [statuses, setStatuses] = useState(() => Object.fromEntries(
    SUPPORTED_EXCHANGES.map(ex => [ex, { loading: true, configured: false, unreadable: false, error: null }]),
  ))
  const mountedRef = useRef(true)

  const fetchExchangeStatus = useCallback(async (exchange, signal) => {
    let result
    try {
      result = await apiGet(`/api/${exchange}/keys`, { signal, allowEmpty: true })
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) return
      if (!mountedRef.current) return
      setStatuses(prev => ({
        ...prev,
        [exchange]: {
          loading: false,
          configured: false,
          unreadable: Boolean(prev[exchange]?.unreadable),
          error: err?.message || 'Failed to load key status',
        },
      }))
      return
    }
    if (!mountedRef.current || signal?.aborted) return
    if (result.ok || result.status === 404) {
      setStatuses(prev => ({
        ...prev,
        [exchange]: {
          loading: false,
          configured: Boolean(result.ok && result.data?.configured),
          unreadable: false,
          error: null,
        },
      }))
      return
    }
    setStatuses(prev => ({
      ...prev,
      [exchange]: {
        loading: false,
        configured: false,
        unreadable: Boolean(prev[exchange]?.unreadable) || isUnreadableKeyCode(result.data?.code),
        error: result.error || 'Failed to load key status',
      },
    }))
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const controller = new AbortController()
    for (const exchange of SUPPORTED_EXCHANGES) {
      void fetchExchangeStatus(exchange, controller.signal)
    }
    return () => {
      mountedRef.current = false
      controller.abort()
    }
  }, [fetchExchangeStatus])

  // Only changes to the return target's own keys move the setup banner. Other tabs still refresh their badge.
  const targetExchange = returnContext?.exchange || null
  const handleKeysChanged = useCallback((exchange, { deleted }) => {
    if (exchange === targetExchange) setSaved(!deleted)
    void fetchExchangeStatus(exchange)
    onSave?.()
  }, [fetchExchangeStatus, onSave, targetExchange])

  const exchangeFunds = funds.filter(fund => fund.name === selectedExchange)
  const exchangeTabs = useMemo(() => SUPPORTED_EXCHANGES.map((exchange) => {
    const badge = getExchangeBadge(statuses[exchange])
    return {
      id: exchange,
      label: formatExchangeName(exchange),
      to: `/keys/${exchange}${location.search}`,
      badge: { label: badge.label, tone: badge.tone, appearance: 'soft', size: 'compact' },
    }
  }), [statuses, location.search])

  return (
    <SettingsPageLayout
      title="Exchange Keys"
      alert={returnContext ? <SetupReturnBanner returnContext={returnContext} saved={saved} /> : null}
    >
      <WorkspaceTabs
        label="Exchanges"
        idPrefix="exchange-tab"
        tabs={exchangeTabs}
        activeTab={selectedExchange}
      />

      <KeysConfig
        key={selectedExchange}
        exchange={selectedExchange}
        funds={exchangeFunds}
        onSave={() => handleKeysChanged(selectedExchange, { deleted: false })}
        onDelete={() => handleKeysChanged(selectedExchange, { deleted: true })}
        onStatusRefresh={() => void fetchExchangeStatus(selectedExchange)}
      />
    </SettingsPageLayout>
  )
}
