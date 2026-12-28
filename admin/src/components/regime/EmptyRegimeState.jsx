import { Link } from '../../lib/router'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { apiGet } from '../../utils/apiClient'
import Button from '../ui/Button'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { buildExchangeKeysPath, buildFundConfigPath } from '../../utils/setupReturn.mjs'

export default function EmptyRegimeState({
  exchange, pair, isDryRun, lifecycle, unreachable = false, onStart, starting = false,
  hasMarketPrice = false, onDismiss,
}) {
  const keysUrl = exchange ? `/api/${exchange}/keys` : null
  const { data: storedKeys, loading: keysLoading, error: keysError, reload: reloadKeys } = useOwnedResource(async options => {
    const result = await apiGet(keysUrl, { ...options, allowEmpty: true })
    if (result.ok || result.status === 404) return { ok: true, data: result.ok ? result.data || {} : {} }
    return { ok: false, error: result.status === 0 ? result.error : 'Failed to load keys' }
  }, { key: keysUrl ?? 'no-keys', enabled: Boolean(keysUrl) })

  const keysConfigured = Boolean(storedKeys?.configured)
  const hasFundRoute = Boolean(exchange && pair)
  const keysPath = hasFundRoute ? buildExchangeKeysPath(exchange, { exchange, pair }) : null
  const configPath = hasFundRoute ? buildFundConfigPath(exchange, pair, { fromSetup: true }) : null
  const isClosed = lifecycle === 'closed'
  const canStart = Boolean(onStart) && !unreachable && !isClosed

  const keyBadge = keysLoading
    ? { label: 'Checking…', className: 'bg-gray-700 text-gray-300' }
    : keysError
      ? { label: 'Status unavailable', className: 'bg-amber-900/50 text-amber-300' }
      : keysConfigured
        ? { label: 'Configured', className: 'bg-green-900/50 text-green-300' }
        : { label: 'Not configured', className: 'bg-amber-900/50 text-amber-300' }

  const keyDescription = keysLoading
    ? 'Checking exchange API credentials.'
    : keysError
      ? 'Could not verify exchange API key status right now. Retry or open API Keys to review credentials.'
      : keysConfigured
        ? `API keys are configured for ${exchange}.`
        : isDryRun
          ? `Optional for dry-run simulation; add ${exchange || 'exchange'} API keys before switching to live trading.`
          : `Add ${exchange || 'exchange'} API keys before starting live trading.`

  return (
    <section aria-label="Fund setup checklist" className="bg-gray-800 border border-gray-700 rounded-lg p-6 sm:p-8">
      <div className="max-w-2xl mx-auto">
        <div className="text-center">
          {/* eslint-disable-next-line no-restricted-syntax -- icon-only SVG, not a text node */}
          <svg className="w-12 h-12 mx-auto mb-3 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 10V3L4 14h7v7l9-11h-7z" />
          </svg>
          <p className="text-lg font-medium text-white">Regime Engine is not running</p>
          <p className="text-sm text-gray-400 mt-2">
            The regime engine uses volatility-driven entries instead of fixed intervals.
            {isClosed ? (
              ' This fund is closed — reopen it from the fund header when you are ready to trade again.'
            ) : unreachable ? (
              ' The exchange engine process is currently unreachable — check Gateway logs or wait for it to reconnect.'
            ) : isDryRun ? (
              <span className="block mt-1 text-purple-300">
                Dry-run mode is enabled — trades will be simulated against live data. Press Start below or in the header to begin.
              </span>
            ) : (
              ' Complete the steps below and press Start to begin adaptive trading.'
            )}
          </p>
        </div>

        <ol className="mt-6 space-y-3 text-left">
          <li className="bg-gray-900/60 border border-gray-700/80 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-amber-400">1.</span>
                <span className="text-sm font-medium text-white">Exchange API Keys</span>
                {exchange && (
                  <span className={`text-xs px-2 py-0.5 rounded-sm ${keyBadge.className}`} role="status">
                    {keyBadge.label}
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-400 mt-1">{keyDescription}</p>
            </div>
            {(keysError || keysPath) && (
              <div className="flex items-center gap-2 shrink-0">
                {keysError && (
                  <Button
                    variant="secondary"
                    size="compact"
                    touchTarget="always"
                    onClick={reloadKeys}
                    loading={keysLoading}
                    loadingLabel="Retrying..."
                  >
                    Retry
                  </Button>
                )}
                {keysPath && (
                  <Link
                    to={keysPath}
                    className={`shrink-0 min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-gray-600 hover:border-gray-500 hover:bg-gray-700/60 text-gray-200 text-xs font-medium px-3 py-1.5 transition-colors`}
                  >
                    Exchange Keys
                  </Link>
                )}
              </div>
            )}
          </li>

          <li className="bg-gray-900/60 border border-gray-700/80 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-amber-400">2.</span>
                <span className="text-sm font-medium text-white">Fund Configuration</span>
              </div>
              <p className="text-xs text-gray-400 mt-1">
                Review allocation, aggressiveness preset, and risk limits before launching.
              </p>
            </div>
            {configPath && (
              <Link
                to={configPath}
                className={`shrink-0 min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center rounded-sm border border-gray-600 hover:border-gray-500 hover:bg-gray-700/60 text-gray-200 text-xs font-medium px-3 py-1.5 transition-colors`}
              >
                Config
              </Link>
            )}
          </li>

          <li className="bg-gray-900/60 border border-gray-700/80 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-amber-400">3.</span>
                <span className="text-sm font-medium text-white">Start Engine</span>
              </div>
              <p className="text-xs text-gray-400 mt-1">
                {isClosed
                  ? 'Reopen this fund from the header before starting the engine.'
                  : unreachable
                    ? 'Engine process is unreachable right now. Wait for it to reconnect or check Gateway logs.'
                    : isDryRun
                      ? 'Start simulated trading against live market data.'
                      : 'Start the regime engine to begin placing adaptive orders.'}
              </p>
            </div>
            {canStart && (
              <Button
                variant="success"
                size="compact"
                className="shrink-0 font-medium"
                onClick={onStart}
                disabled={starting}
              >
                {starting ? 'Starting…' : 'Start'}
              </Button>
            )}
          </li>
        </ol>

        {onDismiss && hasMarketPrice && (
          <div className="mt-5 flex justify-center">
            <Button variant="quiet" size="compact" onClick={onDismiss}>
              Inspect live market data
            </Button>
          </div>
        )}
      </div>
    </section>
  )
}
