import { useEffect, useRef } from 'react'
import RetryBanner from '../ui/RetryBanner'
import { Link } from '../../lib/router'
import ExchangeSelector from '../ExchangeSelector'
import Button from '../ui/Button'
import ServiceStatusBar from '../ui/ServiceStatusBar'

// The controller's action fence already drops a second Start or Stop sent
// before the first response, so the buttons need no guard of their own.
function RegimeControls({ regimeRunning, regimeDryRun, regimeLifecycle, regimeStartState, wsConnected, fundActions }) {
  const { pendingAction, start, stop, requestClose, reopen, reactivate, requestRemove, requestReset } = fundActions
  const starting = pendingAction === 'start'
  const serviceBusy = starting || pendingAction === 'stop'
  const reactivating = pendingAction === 'reactivate'

  return (
    <>
      <ServiceStatusBar
        serviceState={starting ? 'starting' : undefined}
        connectionState={wsConnected ? undefined : 'offline'}
        actions={<>
          {regimeRunning ? (
            <>
              {regimeDryRun && (
                <Button
                  variant="purple"
                  size="responsive-xs"
                  onClick={requestReset}
                  loading={pendingAction === 'reset'}
                  title="Reset dry-run state"
                >
                  Reset
                </Button>
              )}
              {regimeLifecycle === 'active' && (
                <Button
                  variant="warning"
                  size="responsive"
                  className="font-medium"
                  onClick={requestClose}
                  loading={pendingAction === 'close'}
                  title="Block new buys and cancel resting ones. The fund closes once every open position has sold."
                >
                  Close Fund
                </Button>
              )}
              {regimeLifecycle === 'draining' && (
                <Button
                  variant="success"
                  size="responsive"
                  className="font-medium"
                  onClick={reactivate}
                  loading={reactivating}
                  title="Allow new entries again. Open take-profit orders stay in place."
                >
                  Reactivate
                </Button>
              )}
              <Button
                variant="destructive"
                size="responsive"
                className="font-medium"
                onClick={stop}
                loading={serviceBusy}
              >
                Stop
              </Button>
            </>
          ) : regimeLifecycle === 'closed' ? (
            <Button
              size="responsive"
              className="font-medium"
              onClick={reopen}
              loading={pendingAction === 'reopen'}
              disabled={pendingAction === 'remove'}
              title="Restore the fund so it can be started"
            >
              Reopen
            </Button>
          ) : (
            <>
              {regimeLifecycle === 'draining' && (
                <Button
                  variant="success"
                  size="responsive"
                  className="font-medium"
                  onClick={reactivate}
                  loading={reactivating}
                  title="Allow new entries again. Press Start afterwards to resume trading."
                >
                  Reactivate
                </Button>
              )}
              <Button
                variant="success"
                size="responsive"
                className="font-medium"
                onClick={start}
                loading={regimeStartState ? starting : serviceBusy}
                disabled={Boolean(regimeStartState) && pendingAction === 'stop'}
                title={regimeLifecycle === 'draining' ? 'Start the engine. The fund keeps draining until you reactivate it.' : undefined}
              >
                Start
              </Button>
              {regimeStartState && (
                <Button
                  variant="destructive"
                  size="responsive"
                  className="font-medium"
                  onClick={stop}
                  loading={pendingAction === 'stop'}
                  title="Cancel the automatic start of this fund"
                >
                  Stop
                </Button>
              )}
            </>
          )}
          {regimeLifecycle === 'closed' && (
            <Button
              variant="destructive"
              size="responsive"
              className="font-medium"
              onClick={requestRemove}
              loading={pendingAction === 'remove'}
              disabled={pendingAction !== null && pendingAction !== 'remove'}
            >
              Remove fund
            </Button>
          )}
        </>}
      />
    </>
  )
}

// Fund sub-nav: view tabs plus the fund selector and regime engine controls.
// Rendered on fund routes only; global pages have no fund controls.
export default function FundSubNav({
  tabs, buildPath, isActiveTab, fundsUnavailable, exchangesError, retryExchanges,
  currentExchange, currentPair, exchanges, onExchangeChange, onAddFund,
  regimeRunning, regimeDryRun, regimeLifecycle, regimeStartState, wsConnected, fundActions,
  showReconcile = false, reconcileAttentionCount = 0, manualTradesNeedAttention = false, onOpenReconcile,
}) {
  const tabStripRef = useRef(null)
  const activeTabPath = tabs.find(tab => isActiveTab(tab.path))?.path ?? null

  useEffect(() => {
    if (fundsUnavailable) return
    const activeLink = tabStripRef.current?.querySelector('[aria-current="page"]')
    activeLink?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeTabPath, fundsUnavailable])

  return (
    <nav aria-label="Fund views" className="bg-gray-800 border-b border-gray-700">
      <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6">
        <div className="flex flex-col xl:flex-row xl:items-center gap-0 xl:gap-2">
          {!fundsUnavailable && (
            <div className="relative w-full xl:w-auto min-w-0 border-b border-gray-700 xl:border-b-0">
              <div
                ref={tabStripRef}
                className="flex flex-nowrap items-center gap-x-1 overflow-x-auto no-scrollbar min-w-0 -mb-px pr-8 sm:pr-0"
              >
                {tabs.map(tab => (
                  <Link
                    key={tab.path}
                    to={buildPath(tab.path)}
                    aria-current={isActiveTab(tab.path) ? 'page' : undefined}
                    className={`min-h-11 shrink-0 scroll-mr-8 sm:scroll-mr-0 inline-flex items-center px-3 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap border-b-2 ${
                      isActiveTab(tab.path)
                        ? 'text-white border-blue-500'
                        : 'text-gray-400 hover:text-white border-transparent forced-colors:border-b-0 forced-colors:pb-[calc(0.625rem+2px)] sm:forced-colors:pb-[calc(0.75rem+2px)]'
                    }`}
                  >
                    {tab.name}
                  </Link>
                ))}
                {currentExchange && currentPair && (
                  <Link
                    to={`/backups?tab=snapshots&fund=${encodeURIComponent(currentExchange)}/${encodeURIComponent(currentPair)}`}
                    className="min-h-11 shrink-0 inline-flex items-center px-3 sm:px-4 py-2.5 sm:py-3 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap border-b-2 text-gray-400 hover:text-white border-transparent forced-colors:border-b-0 forced-colors:pb-[calc(0.625rem+2px)] sm:forced-colors:pb-[calc(0.75rem+2px)]"
                  >
                    Backups
                  </Link>
                )}
              </div>
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-0 right-0 bottom-px w-8 bg-linear-to-l from-gray-800 via-gray-800/75 to-transparent sm:hidden"
              />
            </div>
          )}
          <div className="flex items-center gap-2 md:gap-3 flex-wrap max-w-full px-3 md:px-0 py-1.5 shrink-0 xl:ml-auto">
            {fundsUnavailable ? (
              <RetryBanner
                variant="inline"
                className="text-xs md:text-sm"
                message={<>Could not load funds ({exchangesError})</>}
                onRetry={retryExchanges}
              />
            ) : (
              <ExchangeSelector
                currentExchange={currentExchange}
                currentPair={currentPair}
                exchanges={exchanges}
                onChange={onExchangeChange}
                onRefresh={retryExchanges}
                onAddFund={onAddFund}
              />
            )}
            {!fundsUnavailable && showReconcile && typeof onOpenReconcile === 'function' && (
              <Button
                type="button"
                onClick={onOpenReconcile}
                variant="secondary"
                size="responsive"
                className={`gap-2 font-medium border ${reconcileAttentionCount > 0 ? 'border-amber-500/60' : 'border-gray-600/80'}`}
              >
                <span>Reconcile Ledger</span>
                {reconcileAttentionCount > 0 && (
                  <>
                    <span
                      aria-hidden="true"
                      className="inline-flex items-center justify-center min-w-5 h-5 px-1.5 rounded-full bg-amber-400 text-gray-950 font-mono text-xs font-semibold tabular-nums"
                    >
                      {reconcileAttentionCount}
                    </span>
                    <span className="sr-only">
                      {manualTradesNeedAttention
                        ? `${reconcileAttentionCount} ledger items including manual trades need attention`
                        : `${reconcileAttentionCount} ledger ${reconcileAttentionCount === 1 ? 'item needs' : 'items need'} attention`}
                    </span>
                  </>
                )}
              </Button>
            )}
            {!fundsUnavailable && regimeRunning !== null && (
              <RegimeControls
                key={`${currentExchange}:${currentPair}`}
                regimeRunning={regimeRunning}
                regimeDryRun={regimeDryRun}
                regimeLifecycle={regimeLifecycle}
                regimeStartState={regimeStartState}
                wsConnected={wsConnected}
                fundActions={fundActions}
              />
            )}
          </div>
        </div>
      </div>
    </nav>
  )
}
