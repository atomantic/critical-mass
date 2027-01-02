import { memo } from 'react'
import Card from '../ui/Card'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import CapitalAdjust from './CapitalAdjust'
import { apyLabel, pnlColorClass, signedPrefix } from '../../utils/pnlFormat.mjs'

function PositionCard({ position, apy, market, celestial, config, asset, isDryRun, dryRunState, exchange, pairQuery, fetchConfig, fetchStatus, addToast, quoteCurrency = 'USD' }) {
  const { formatMoney, formatPrice, quoteLabel } = quoteFormatters(quoteCurrency)
  const projectionReady = apy.projectionReady ?? apy.elapsedDays >= 1
  const { realizedReturn = 0, totalReturn = 0, priceUnknown, reservesValue = 0, capitalBasis = 0, averageCapital } = apy
  const assetPnL = position.realizedAssetPnL || 0
  // Percentages measure against the time-weighted principal when deposits or
  // withdrawals were recorded, matching the server's APY denominator.
  const returnBasis = averageCapital || capitalBasis
  const realizedPct = returnBasis > 0 ? 100 * realizedReturn / returnBasis : 0
  // Market value of the held position and of position plus reserves. The
  // reserves value and every P&L figure come from the server.
  const lastPrice = market?.lastPrice || 0
  const heldAsset = position.totalAsset || 0
  const currentValueUnknown = heldAsset > 0 && !(lastPrice > 0)
  const currentValue = heldAsset * lastPrice
  // The server reports 0 with no mark; do not show that as a green +$0.00.
  const unrealizedUnknown = heldAsset > 0 && (priceUnknown || currentValueUnknown)

  return (
    <Card className="overflow-hidden">
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-medium text-gray-400">Position</h2>
        <div className="flex items-center gap-2">
          {isDryRun && <span className="text-xs text-purple-400">(Simulated)</span>}
          <span className="text-xs text-gray-400">Buys {position.cycleBuys ?? 0}/{fieldValue(config, 'maxCycleBuys')}</span>
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
        <div className="min-w-0">
          <div className="text-gray-400">{asset} Held</div>
          <div className="text-orange-400 font-mono truncate">{formatAsset(position.totalAsset)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">On Order</div>
          <div className="text-yellow-400 font-mono truncate">{formatAsset(isDryRun && dryRunState?.pnl?.assetOnOrder ? dryRunState.pnl.assetOnOrder : position.assetOnOrder || 0)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Reserves</div>
          <div className="text-cyan-400 font-mono truncate">{formatAsset(position.realizedAssetPnL || 0)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Cost Basis</div>
          <div className="text-white font-mono truncate">{position.totalCostBasis == null ? formatMoney(0, { decimals: 0 }) : formatMoney(position.totalCostBasis)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Avg Cost</div>
          <div className="text-white font-mono truncate">{formatPrice(position.avgCostBasis)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Cycle</div>
          <div className="text-white font-mono">{(position.cyclesCompleted || 0) + 1}</div>
        </div>
      </div>
      <div className="mt-2 pt-2 border-t border-gray-700 grid grid-cols-2 gap-2 text-xs">
        <div className="bg-gray-900/50 rounded-sm p-2 min-w-0">
          <div className="text-gray-400">Unrealized P&L</div>
          <div className={`font-mono text-base ${unrealizedUnknown ? 'text-amber-400' : pnlColorClass(position.unrealizedPnL)}`}>
            {unrealizedUnknown ? 'Price unavailable' : formatMoney(position.unrealizedPnL || 0, { signed: true })}
          </div>
        </div>
        <div className="bg-gray-900/50 rounded-sm p-2 min-w-0">
          <div className="text-gray-400 wrap-break-word">Realized {quoteLabel} {realizedPct ? `(${realizedPct.toFixed(2)}%)` : ''}</div>
          <div className={`font-mono text-base ${pnlColorClass(realizedReturn)}`}>
            {formatMoney(realizedReturn, { signed: true })}
          </div>
          {assetPnL !== 0 && (
            <div className={`${assetPnL < 0 ? 'text-amber-400' : 'text-orange-400'} text-xs font-mono`}>
              <div className="wrap-break-word">Holdback: {signedPrefix(assetPnL)}{formatAsset(assetPnL)} {asset}</div>
              <div className={priceUnknown ? 'text-amber-400' : 'truncate'}>
                {priceUnknown ? 'Price unavailable' : formatMoney(reservesValue, { signed: true })}
              </div>
            </div>
          )}
        </div>
        <div className="bg-gray-900/50 rounded-sm p-2 min-w-0">
          <div className="text-gray-400">Current Value</div>
          <div className={`font-mono truncate ${currentValueUnknown ? 'text-amber-400' : 'text-white'}`}>
            {currentValueUnknown ? 'Price unavailable' : formatMoney(currentValue)}
          </div>
        </div>
        <div className="bg-gray-900/50 rounded-sm p-2 min-w-0">
          <div className="text-gray-400 truncate" title={`${asset} held plus reserves at the current price`}>Combined Value</div>
          <div className={`font-mono truncate ${priceUnknown || currentValueUnknown ? 'text-amber-400' : 'text-white'}`}>
            {priceUnknown || currentValueUnknown ? 'Price unavailable' : formatMoney(currentValue + reservesValue)}
          </div>
        </div>
        <div className="col-span-2 flex items-baseline justify-between gap-2 bg-gray-900/50 rounded-sm p-2">
          <div className="text-gray-400">Total Return</div>
          <div className={`font-mono ${priceUnknown ? 'text-amber-400' : pnlColorClass(totalReturn)}`}>
            {priceUnknown ? 'Price unavailable' : formatMoney(totalReturn, { signed: true })}
          </div>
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

      {/* APY & Returns Section */}
      {apy.engineStartTime && (
        <div className="mt-2 pt-2 border-t border-gray-700 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-gray-400 mb-2">
            <span>Deposited: <span className="font-mono text-gray-200">{formatMoney(capitalBasis)}</span></span>
            <span className="text-green-400">Max: <span className="font-mono">{formatMoney(apy.maxUsdcDeployed)}</span></span>
            <span>{apyLabel(apy.apyBasis, apy.elapsedDays)}: {priceUnknown ? 'Price unavailable' : projectionReady
              ? `${(apy.estimatedApy || 0).toFixed(1)}%${apy.isApyClamped ? ' (capped)' : ''}` : 'Awaiting 24h'}</span>
            <span>Running: {Number.isFinite(apy.elapsedDays) ? `${apy.elapsedDays.toFixed(1)}d` : '—'}</span>
            <span>{Number.isFinite(apy.cyclesPerDay) ? `${apy.cyclesPerDay.toFixed(1)} cycles/day` : '—'}</span>
            <CapitalAdjust quoteCurrency={quoteCurrency} apy={apy} exchange={exchange} pairQuery={pairQuery} fetchConfig={fetchConfig} fetchStatus={fetchStatus} addToast={addToast} />
          </div>
          {projectionReady && !priceUnknown && (() => {
            const dailyUsdc = apy.estimatedDailyUsdc || 0
            const dailyAsset = apy.estimatedDailyAsset || 0
            const dailyOp = dailyAsset < 0 ? '-' : '+'
            const absDailyAsset = Math.abs(dailyAsset)
            const assetClass = dailyAsset < 0 ? 'text-amber-400' : 'text-orange-400'
            return (
              <div className="grid grid-cols-2 gap-2">
                <div className="bg-green-900/20 border border-green-700/30 rounded-sm p-1.5 min-w-0">
                  <div className={`${DARK_TEXT_TOKENS.greenAccent} text-2xs`}>Daily realized run rate</div>
                  <div className="flex flex-col font-mono text-xs min-w-0">
                    <span className="text-green-400">{formatMoney(dailyUsdc)} {dailyOp} <span className={assetClass}>{formatAsset(absDailyAsset, asset)}</span></span>
                    <span className="text-green-400">= {formatMoney(dailyUsdc + dailyAsset * (market.lastPrice || 0))}</span>
                  </div>
                </div>
                <div className="bg-cyan-900/20 border border-cyan-700/30 rounded-sm p-1.5 min-w-0">
                  <div className={`${DARK_TEXT_TOKENS.cyanAccent} text-2xs`}>Annual realized run rate</div>
                  <div className="flex flex-col font-mono text-xs min-w-0">
                    <span className="text-green-400">{formatMoney(dailyUsdc * 365)} {dailyOp} <span className={assetClass}>{formatAsset(absDailyAsset * 365, asset)}</span></span>
                    <span className="text-cyan-400">= {formatMoney((dailyUsdc + dailyAsset * (market.lastPrice || 0)) * 365)}</span>
                  </div>
                </div>
              </div>
            )
          })()}
        </div>
      )}

      {isDryRun && dryRunState?.pnl && (
        <div className="mt-3 pt-3 border-t border-gray-700 text-xs">
          <div className="text-purple-400 mb-1">Dry-Run Stats</div>
          <div className="grid grid-cols-2 gap-2 text-gray-400">
            <div className="min-w-0 truncate">Simulated Buys: {formatAsset(dryRunState.pnl.totalBought || 0)} {asset}</div>
            <div className="min-w-0 truncate">Simulated Sells: {formatAsset(dryRunState.pnl.totalSold || 0)} {asset}</div>
            <div className="min-w-0 truncate">{asset} on Order: <span className="text-yellow-400">{formatAsset(dryRunState.pnl.assetOnOrder || 0)}</span></div>
            <div className="min-w-0 truncate">{asset} Reserves: <span className="text-cyan-400">{formatAsset(position.realizedAssetPnL || 0)}</span></div>
            <div>Filled Orders: {dryRunState.pnl.filledOrderCount || 0}</div>
            <div>Avg Entry: {formatPrice(dryRunState.pnl.avgEntryPrice)}</div>
          </div>
        </div>
      )}
    </Card>
  )
}

export default memo(PositionCard)
