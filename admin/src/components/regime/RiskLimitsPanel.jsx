import Card from '../ui/Card'
import SafeLink from '../ui/SafeLink'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { formatQuote, formatAsset, isUsdQuote } from '../../utils/format.mjs'
import Button from '../ui/Button'
import React from 'react'

function RiskLimitsPanel({ quoteCurrency, risk, position, config, committedUsdc, dailyBuy, asset, exchange, pair, setDrawdownResumeConfirm }) {
  const hasDailyBuy = Boolean(dailyBuy && dailyBuy.limitUsdc > 0)
  const riskConfigHref = exchange && pair ? `/${exchange}/${encodeURIComponent(pair)}/config?tab=risk` : null
  return (
    <>
      <Card padding="p-3">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h2 className="text-xs font-medium text-gray-400">Risk Limits</h2>
          <div className="flex items-center gap-2">
            {riskConfigHref && (
              <SafeLink
                to={riskConfigHref}
                className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-xs font-medium text-blue-400 hover:text-blue-300 transition-colors`}
              >
                Risk settings
              </SafeLink>
            )}
            {risk.isDrawdownPaused && (
              <Button
                onClick={() => setDrawdownResumeConfirm(true)}
                title={risk.equityDepleted ? 'Fund equity is depleted — the time-based auto-reset does not apply; resume manually once equity recovers.' : undefined}
                variant="success" size="micro" className="gap-1"
              >
                <span className="w-1.5 h-1.5 bg-red-500 rounded-full animate-pulse"></span>
                Resume
              </Button>
            )}
          </div>
        </div>
        {risk.isDrawdownPaused && risk.equityDepleted && (
          <div className="text-2xs text-red-400 mb-2">
            Equity depleted (100% drawdown) — no auto-reset; requires manual resume once funded.
          </div>
        )}
        <div className={`grid ${hasDailyBuy ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'} gap-2`}>
          <div className="text-center">
            <div className="text-2xs text-gray-400 mb-1">{asset}</div>
            <div className="text-xs text-white font-mono">{formatAsset(position.totalAsset)}</div>
            <div className="h-1 bg-gray-700 rounded-full overflow-hidden mt-1">
              <div className="h-full bg-orange-500 transition-all" style={{ width: config?.maxAssetExposure ? `${Math.min(100, ((position.totalAsset || 0) / config.maxAssetExposure) * 100)}%` : '0%' }} />
            </div>
            <div className="text-2xs text-gray-400">{config?.maxAssetExposure ? `/ ${config.maxAssetExposure}` : 'uncapped'}</div>
          </div>
          <div className="text-center">
            <div className="text-2xs text-gray-400 mb-1">{quoteCurrency}</div>
            {(() => {
              const filled = position.totalCostBasis || 0
              const committed = committedUsdc || 0
              const total = filled + committed
              const max = fieldValue(config, 'maxUsdcDeployed')
              // A $0 cap is valid (it blocks every buy), so size the bar without dividing by it.
              const pctOfMax = amount => (max > 0 ? (amount / max) * 100 : (amount > 0 ? 100 : 0))
              return <>
                <div className="text-xs text-white font-mono">{formatQuote(total, quoteCurrency)}{committed > 0 && <span className="text-indigo-400 text-2xs"> ({formatQuote(filled, quoteCurrency)} + {formatQuote(committed, quoteCurrency)} pending)</span>}</div>
                <div className="h-1 bg-gray-700 rounded-full overflow-hidden mt-1 flex">
                  <div className="h-full bg-blue-500 transition-all" style={{ width: `${Math.min(100, pctOfMax(filled))}%` }} />
                  {committed > 0 && <div className="h-full bg-indigo-500 transition-all" style={{ width: `${Math.min(100 - pctOfMax(filled), pctOfMax(committed))}%` }} />}
                </div>
                <div className="text-2xs text-gray-400">/ {isUsdQuote(quoteCurrency) ? `$${max}` : `${max} ${quoteCurrency}`}</div>
              </>
            })()}
          </div>
          {(() => {
            // Live fund drawdown from peak (risk manager); the persisted
            // worst-seen value is shown as a secondary label.
            const dd = risk.currentDrawdownPercent || 0
            const maxSeen = position.maxDrawdownSeen || 0
            const limit = fieldValue(config, 'maxDrawdownPercent')
            return (
              <div className="text-center">
                <div className="text-2xs text-gray-400 mb-1">Drawdown</div>
                <div className={`text-xs font-mono ${dd > limit * 0.8 ? 'text-yellow-400' : 'text-white'}`}>
                  {dd.toFixed(1)}%
                </div>
                <div className="h-1 bg-gray-700 rounded-full overflow-hidden mt-1">
                  <div className="h-full bg-red-500 transition-all" style={{ width: `${Math.min(100, (dd / limit) * 100)}%` }} />
                </div>
                <div className="text-2xs text-gray-400">/ {limit}%{maxSeen > 0 ? ` · max ${maxSeen.toFixed(1)}%` : ''}</div>
              </div>
            )
          })()}
          {hasDailyBuy && (() => {
            const held = dailyBuy.heldUsdc || 0
            const limit = dailyBuy.limitUsdc
            const pct = Math.min(100, Math.max(0, (held / limit) * 100))
            const isReached = Boolean(dailyBuy.reached)
            const isHigh = pct >= 80
            const valueClass = isReached ? 'text-red-400' : isHigh ? 'text-amber-400' : 'text-white'
            const barClass = isReached ? 'bg-red-500' : isHigh ? 'bg-amber-500' : 'bg-cyan-500'
            return (
              <div className="text-center">
                <div className="text-2xs text-gray-400 mb-1">24h Buy Cap</div>
                <div className={`text-xs font-mono ${valueClass}`}>
                  {formatQuote(held, quoteCurrency)}
                </div>
                <div className="h-1 bg-gray-700 rounded-full overflow-hidden mt-1">
                  <div className={`h-full ${barClass} transition-all`} style={{ width: `${pct}%` }} />
                </div>
                <div className="text-2xs text-gray-400">
                  / {isUsdQuote(quoteCurrency) ? `$${limit}` : `${limit} ${quoteCurrency}`}
                  {isReached ? ' · capped' : ''}
                </div>
              </div>
            )
          })()}
        </div>
      </Card>
    </>
  )
}

export default React.memo(RiskLimitsPanel)
