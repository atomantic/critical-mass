import { formatPriceByMagnitude, formatUsd } from '../../utils/format.mjs'
import Button from '../ui/Button'
import React, { useState } from 'react'
import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { plural } from '../../utils/plural.mjs'
import { describeActionFailure } from '../../utils/actionFailure.mjs'
import { apiPost } from '../../utils/apiClient'
import CapitalAdjust from './CapitalAdjust'
import { pnlColorClass, signedPrefix } from '../../utils/pnlFormat.mjs'

/**
 * RegimeDashboard "Position" card — current position, unrealized/realized
 * P&L, the Recalculate-from-fills flow, and the APY/Returns section (which
 * embeds <CapitalAdjust> for the "Available capital" inline form). Owns its
 * own recalculate draft/in-flight state; the parent supplies fetched
 * status/config data and the shared refetch/toast callbacks.
 */
function PositionCard({ position, apy, market, celestial, config, asset, isDryRun, dryRunState, exchange, pairQuery, fetchConfig, fetchStatus, fetchFills, addToast }) {
  const [recalculating, setRecalculating] = useState(false)
  const [recalcPreview, setRecalcPreview] = useState(null)

  const handleRecalculatePreview = async () => {
    setRecalculating(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/recalculate${pairQuery}`, { apply: false })
      if (result.status === 0) throw new Error(result.error || 'Network error')
      const data = result.data ?? {}
      if (result.ok && data.success) {
        setRecalcPreview(data)
      } else {
        addToast?.({ type: 'error', title: 'Recalculate failed', message: result.error || describeActionFailure(result.status, data) })
      }
    } catch (err) {
      addToast?.({ type: 'error', title: 'Recalculate failed', message: err.message })
    } finally {
      setRecalculating(false)
    }
  }

  const handleRecalculateApply = async () => {
    setRecalculating(true)
    try {
      const result = await apiPost(`/api/${exchange}/regime/recalculate${pairQuery}`, { apply: true })
      if (result.status === 0) throw new Error(result.error || 'Network error')
      const data = result.data ?? {}
      if (result.ok && data.success) {
        setRecalcPreview(null)
        // Apply re-tags fill cycleIds, which the fill-marker refresh does not see.
        await Promise.all([fetchStatus?.(), fetchFills?.()])
      } else {
        addToast?.({ type: 'error', title: 'Recalculate failed', message: result.error || describeActionFailure(result.status, data) })
      }
    } catch (err) {
      addToast?.({ type: 'error', title: 'Recalculate failed', message: err.message })
    } finally {
      setRecalculating(false)
    }
  }

  const projectionReady = apy.projectionReady ?? apy.elapsedDays >= 1

  return (
    <div className="bg-gray-800 rounded-lg p-4 overflow-hidden">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-sm font-medium text-gray-400">Position</h3>
        <div className="flex items-center gap-2">
          {isDryRun && <span className="text-xs text-purple-400">(Simulated)</span>}
          <span className="text-xs text-gray-400">Buys {position.cycleBuys || position.ladderStep || 0}/{fieldValue(config, 'maxCycleBuys')}</span>
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
        <div className="min-w-0">
          <div className="text-gray-400">{asset} Held</div>
          <div className="text-orange-400 font-mono truncate">{position.totalAsset?.toFixed(8) || '0'}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">On Order</div>
          <div className="text-yellow-400 font-mono truncate">{(isDryRun && dryRunState?.pnl?.assetOnOrder ? dryRunState.pnl.assetOnOrder : position.assetOnOrder || 0).toFixed(8)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Reserves</div>
          <div className="text-cyan-400 font-mono truncate">{(position.realizedAssetPnL || 0).toFixed(8)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Cost Basis</div>
          <div className="text-white font-mono truncate">{position.totalCostBasis == null ? '$0' : formatUsd(position.totalCostBasis, { grouping: false })}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Avg Cost</div>
          <div className="text-white font-mono truncate">{formatPriceByMagnitude(position.avgCostBasis, { usd: true })}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Cycle</div>
          <div className="text-white font-mono">{(position.cyclesCompleted || 0) + 1}</div>
        </div>
      </div>
      <div className="mt-2 pt-2 border-t border-gray-700 grid grid-cols-2 gap-2 text-xs">
        <div className="bg-gray-900/50 rounded-sm p-2 min-w-0">
          <div className="text-gray-400">Unrealized P&L</div>
          <div className={`font-mono text-base ${pnlColorClass(position.unrealizedPnL)}`}>
            {formatUsd(position.unrealizedPnL || 0, { signed: true })}
          </div>
        </div>
        <div className="bg-gray-900/50 rounded-sm p-2 min-w-0">
          {(() => {
            const usdPnL = position.realizedPnL || 0
            const assetPnL = position.realizedAssetPnL || 0
            const assetUsd = assetPnL * (market.lastPrice || 0)
            // Percent should match the displayed USD figure: realized USD over what was actually deposited.
            // Don't conflate with held-asset value at current price (volatile, grows with BTC price).
            // eslint-disable-next-line no-restricted-syntax -- apy totals, not a regime setting default
            const denom = apy.depositedCapital || apy.initialCapital || 0
            const pct = denom > 0 ? (usdPnL / denom) * 100 : 0
            return <>
              <div className="text-gray-400 truncate">Realized USD {pct ? `(${pct.toFixed(2)}%)` : ''}</div>
              <div className={`font-mono text-base ${pnlColorClass(usdPnL)}`}>
                {formatUsd(usdPnL, { signed: true })}
              </div>
              {/* Signed: a stale-TP oversell can draw reserves below zero (same as FilledOrdersSection). */}
              {assetPnL !== 0 && (
                <div className={`${assetPnL < 0 ? 'text-amber-400' : 'text-orange-400'} text-xs font-mono`}>
                  <div className="truncate">Holdback: {signedPrefix(assetPnL)}{assetPnL.toFixed(8)} {asset}</div>
                  {assetUsd !== 0 && <div className="truncate">{formatUsd(assetUsd, { signed: true })}</div>}
                </div>
              )}
            </>
          })()}
        </div>
      </div>

      {/* Celestial Bodies Summary */}
      {celestial && (
        <div className="mt-2 pt-2 border-t border-gray-700 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-gray-400">Celestial Bodies</span>
            <span className="text-cyan-400 font-mono">{celestial.bodiesActive || 0} active / {celestial.bodiesCompleted || 0} completed</span>
          </div>
        </div>
      )}

      {/* Recalculate Button */}
      {!recalcPreview && (
        <Button
          onClick={handleRecalculatePreview}
          disabled={recalculating}
          variant="secondary" size="compact-xs" className="mt-2 w-full"
        >
          {recalculating ? 'Calculating...' : 'Recalculate from Fills'}
        </Button>
      )}

      {/* Recalculate Preview Modal */}
      {recalcPreview && (
        <div className="mt-3 p-3 bg-gray-900 rounded-sm border border-yellow-600/50">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm font-medium text-yellow-400">Recalculate Preview</span>
            <Button
              onClick={() => setRecalcPreview(null)}
              variant="quiet" size="inline"
            >
              ×
            </Button>
          </div>

          {recalcPreview.orphansFixed > 0 && (
            <div className="text-xs text-blue-400 mb-2">
              Will fix {plural(recalcPreview.orphansFixed, "fill")} with missing cycle ID
            </div>
          )}

          <div className="grid grid-cols-3 gap-2 text-xs mb-3">
            <div className="text-gray-400">Field</div>
            <div className="text-gray-400">Before</div>
            <div className="text-gray-400">After</div>

            <div className="text-gray-300">Cycles</div>
            <div className="text-gray-400">{recalcPreview.changes?.cyclesCompleted?.before}</div>
            <div className={recalcPreview.changes?.cyclesCompleted?.before !== recalcPreview.changes?.cyclesCompleted?.after ? 'text-yellow-400' : 'text-gray-400'}>
              {recalcPreview.changes?.cyclesCompleted?.after}
            </div>

            <div className="text-gray-300">P&L</div>
            <div className="text-gray-400">{formatUsd(recalcPreview.changes?.realizedPnL?.before)}</div>
            <div className={recalcPreview.changes?.realizedPnL?.before !== recalcPreview.changes?.realizedPnL?.after ? 'text-yellow-400' : 'text-gray-400'}>
              {formatUsd(recalcPreview.changes?.realizedPnL?.after)}
            </div>

            <div className="text-gray-300">{asset} Reserves</div>
            <div className="text-gray-400">{recalcPreview.changes?.realizedAssetPnL?.before?.toFixed(8)}</div>
            <div className={recalcPreview.changes?.realizedAssetPnL?.before !== recalcPreview.changes?.realizedAssetPnL?.after ? 'text-cyan-400' : 'text-gray-400'}>
              {recalcPreview.changes?.realizedAssetPnL?.after?.toFixed(8)}
            </div>

            <div className="text-gray-300">Cycle Buys</div>
            <div className="text-gray-400">{recalcPreview.changes?.cycleBuys?.before ?? recalcPreview.changes?.ladderStep?.before}</div>
            <div className={(recalcPreview.changes?.cycleBuys?.before ?? recalcPreview.changes?.ladderStep?.before) !== (recalcPreview.changes?.cycleBuys?.after ?? recalcPreview.changes?.ladderStep?.after) ? 'text-yellow-400' : 'text-gray-400'}>
              {recalcPreview.changes?.cycleBuys?.after ?? recalcPreview.changes?.ladderStep?.after}
            </div>
          </div>

          {recalcPreview.cycleDetails?.length > 0 && (
            <div className="mb-3">
              <div className="text-xs text-gray-400 mb-1">Completed Cycles:</div>
              {recalcPreview.cycleDetails.map((cycle, i) => (
                <div key={i} className="text-xs text-gray-400 pl-2">
                  {cycle.cycleId?.replace('cycle-', '#')} - {plural(cycle.buys, "buy")}, P&L: {formatUsd(cycle.pnl, { grouping: false })}, holdback: {cycle.holdbackAsset?.toFixed(8)} {asset}
                </div>
              ))}
            </div>
          )}

          <div className="flex gap-2">
            <Button
              onClick={handleRecalculateApply}
              disabled={recalculating}
              variant="warning" size="compact-xs" className="flex-1"
            >
              {recalculating ? 'Applying...' : 'Apply Changes'}
            </Button>
            <Button
              onClick={() => setRecalcPreview(null)}
              variant="secondary" size="compact-xs"
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {/* APY & Returns Section */}
      {apy.engineStartTime && (
        <div className="mt-2 pt-2 border-t border-gray-700 text-xs">
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-gray-400 mb-2">
            <span>Deposited: {formatUsd(apy.depositedCapital || apy.initialCapital, { decimals: 0, maxDecimals: 3, locale: [] })}</span>
            <span className="text-green-400">Max: {formatUsd(apy.maxUsdcDeployed, { decimals: 0, maxDecimals: 3, locale: [] })}</span>
            <CapitalAdjust apy={apy} exchange={exchange} pairQuery={pairQuery} fetchConfig={fetchConfig} fetchStatus={fetchStatus} addToast={addToast} />
            <span>Total-return APY: {projectionReady
              ? `${(apy.estimatedApy || 0).toFixed(1)}%${apy.isApyClamped ? ' (capped)' : ''}` : 'Awaiting 24h'}</span>
            <span>Running: {apy.elapsedDays?.toFixed(1)}d</span>
            <span>{apy.cyclesPerDay?.toFixed(1)} cycles/day</span>
          </div>
          {projectionReady && <div className="grid grid-cols-2 gap-2">
            <div className="bg-green-900/20 border border-green-700/30 rounded-sm p-1.5 min-w-0">
              <div className="text-green-400/70 text-2xs">Daily realized run rate</div>
              <div className="flex flex-col font-mono text-xs min-w-0">
                <span className="text-green-400">{formatUsd(apy.estimatedDailyUsdc || 0)} + <span className="text-orange-400">{(apy.estimatedDailyAsset || 0).toFixed(8)}</span></span>
                <span className="text-green-400">= {formatUsd((apy.estimatedDailyUsdc || 0) + (apy.estimatedDailyAsset || 0) * (market.lastPrice || 0))}</span>
              </div>
            </div>
            <div className="bg-cyan-900/20 border border-cyan-700/30 rounded-sm p-1.5 min-w-0">
              <div className="text-cyan-400/70 text-2xs">Annual realized run rate</div>
              <div className="flex flex-col font-mono text-xs min-w-0">
                <span className="text-green-400">{formatUsd((apy.estimatedDailyUsdc || 0) * 365)} + <span className="text-orange-400">{((apy.estimatedDailyAsset || 0) * 365).toFixed(6)} {asset}</span></span>
                <span className="text-cyan-400">= {formatUsd(((apy.estimatedDailyUsdc || 0) + (apy.estimatedDailyAsset || 0) * (market.lastPrice || 0)) * 365)}</span>
              </div>
            </div>
          </div>}
        </div>
      )}

      {isDryRun && dryRunState?.pnl && (
        <div className="mt-3 pt-3 border-t border-gray-700 text-xs">
          <div className="text-purple-400 mb-1">Dry-Run Stats</div>
          <div className="grid grid-cols-2 gap-2 text-gray-400">
            <div className="min-w-0 truncate">Simulated Buys: {dryRunState.pnl.totalBought?.toFixed(8) || 0} {asset}</div>
            <div className="min-w-0 truncate">Simulated Sells: {dryRunState.pnl.totalSold?.toFixed(8) || 0} {asset}</div>
            <div className="min-w-0 truncate">{asset} on Order: <span className="text-yellow-400">{dryRunState.pnl.assetOnOrder?.toFixed(8) || 0}</span></div>
            <div className="min-w-0 truncate">{asset} Reserves: <span className="text-cyan-400">{position.realizedAssetPnL?.toFixed(8) || 0}</span></div>
            <div>Filled Orders: {dryRunState.pnl.filledOrderCount || 0}</div>
            <div>Avg Entry: {formatPriceByMagnitude(dryRunState.pnl.avgEntryPrice, { usd: true })}</div>
          </div>
        </div>
      )}
    </div>
  )
}

export default PositionCard
