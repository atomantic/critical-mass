import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from '../lib/router'
import { useLocation } from '../lib/routerContext'
import { apiGet } from '../utils/apiClient'
import { loadAddFundDraft } from '../utils/addFundDraft.mjs'
import { parseSetupReturn } from '../utils/setupReturn.mjs'
import { formatExchangeName } from './exchangeStyles'
import KeysConfig from './KeysConfig'
import PageHeader from './ui/PageHeader'
import StatusBadge from './ui/StatusBadge'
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

  return (
    <div className="space-y-5">
      <div className="space-y-3.5">
        <PageHeader title="Exchange Keys" />
        <SetupReturnBanner returnContext={returnContext} saved={saved} />
      </div>

      {/* Exchange selector strip */}
      <div className="relative border-b border-gray-700">
        <nav aria-label="Exchanges" className="flex flex-nowrap items-center gap-6 overflow-x-auto no-scrollbar min-w-0 -mb-px pr-8 sm:pr-0">
          {SUPPORTED_EXCHANGES.map((exchange) => {
            const isSelected = exchange === selectedExchange
            const badge = getExchangeBadge(statuses[exchange])
            return (
              <Link
                key={exchange}
                to={`/keys/${exchange}${location.search}`}
                aria-current={isSelected ? 'page' : undefined}
                className={`min-h-11 shrink-0 inline-flex items-center gap-2.5 pb-3 pt-1 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                  isSelected
                    ? 'text-white border-blue-500'
                    // Forced colors paint the transparent border as a line, so drop it and keep the box height.
                    : 'text-gray-400 hover:text-gray-200 border-transparent forced-colors:border-b-0 forced-colors:pb-[calc(0.75rem+2px)]'
                }`}
              >
                <span>{formatExchangeName(exchange)}</span>
                <StatusBadge tone={badge.tone} appearance="soft" size="compact">
                  {badge.label}
                </StatusBadge>
              </Link>
            )
          })}
        </nav>
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-0 bottom-px w-10 bg-gradient-to-l from-gray-900 via-gray-900/75 to-transparent sm:hidden"
        />
      </div>

      <KeysConfig
        key={selectedExchange}
        exchange={selectedExchange}
        funds={exchangeFunds}
        onSave={() => handleKeysChanged(selectedExchange, { deleted: false })}
        onDelete={() => handleKeysChanged(selectedExchange, { deleted: true })}
        onStatusRefresh={() => void fetchExchangeStatus(selectedExchange)}
      />
    </div>
  )
}
