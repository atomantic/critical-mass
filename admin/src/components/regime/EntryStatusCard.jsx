import { ConfigTooltip } from './RegimeHelp'
import { REGIME_TOOLTIPS } from './regimeTooltips'
import { HEALTH_COLORS, MACRO_COLORS } from './regimeStyles'
import { useNow } from '../../hooks/useNow'
import { dailyBuyStatus, minimumBuyStatus } from '../../utils/minimumBuyCopy.mjs'

// Its own component so only this line re-renders with the countdown.
function MinimumBuyLine({ minimumBuy, entryBlock, quoteCurrency }) {
  const now = useNow()
  const isHeld = Boolean(minimumBuy.hold)
  return (
    <div className="flex items-center gap-1">
      <span aria-hidden="true" className={`w-1.5 h-1.5 shrink-0 rounded-full ${isHeld ? 'bg-amber-400' : 'bg-cyan-400'}`} />
      <span className={`text-xs ${isHeld ? 'text-amber-300' : 'text-gray-400'}`}>
        {minimumBuyStatus(minimumBuy, entryBlock, now, quoteCurrency)}
      </span>
    </div>
  )
}

export default function EntryStatusCard({ healthMode, regimeMode, entryMode, singleOrders, celestial, macroEnabled, maxCelestialBodies, macro, trendScale, entryBlock, minimumBuy, dailyBuy, quoteCurrency }) {
  const isTrend = regimeMode === 'TREND'
  const scaleNum = Number(trendScale)
  const trendBuys = isTrend && !Number.isNaN(scaleNum) && scaleNum > 0
  // A ladder is not resized by Trend Scale. Only a scale of 0 stops it.
  // The single orders Cash Pacing places for a ladder fund are resized.
  const isLadder = entryMode === 'ladder' && !singleOrders

  const regimeDotClass = isTrend
    ? (trendBuys ? (isLadder ? 'bg-green-400' : 'bg-yellow-400') : 'bg-red-400')
    : 'bg-green-400'
  const regimeStatusText = isTrend
    ? (trendBuys ? (isLadder ? 'Allowed' : `Reduced (${trendScale}×)`) : 'Blocked')
    : 'Allowed'

  return (
    <>
      <div className="col-span-1">
        <div className="bg-gray-900 rounded-sm p-1.5 h-full">
          <div className="text-2xs text-gray-400 mb-0.5">
            Entry Status<ConfigTooltip topic="Entry Status" tip={REGIME_TOOLTIPS.entryStatus} align="left" width="w-72" />
          </div>
          <div className="space-y-0.5">
            <div className="flex items-center gap-1">
              <span className="text-2xs text-gray-400 shrink-0">Gate</span>
              <span aria-hidden="true" className={`w-1.5 h-1.5 shrink-0 rounded-full ${entryBlock ? 'bg-amber-400' : healthMode === 'ACTIVE' ? 'bg-green-400' : 'bg-yellow-400'}`} />
              <span className={`text-xs ${entryBlock ? 'text-amber-300' : ''}`}>
                {entryBlock ? `Buys blocked: ${entryBlock}` : healthMode === 'ACTIVE' ? 'Ready' : (HEALTH_COLORS[healthMode]?.label || healthMode)}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <span className="text-2xs text-gray-400 shrink-0">Regime</span>
              <span aria-hidden="true" className={`w-1.5 h-1.5 shrink-0 rounded-full ${regimeDotClass}`} />
              <span className="text-xs text-gray-400">
                {regimeStatusText}
              </span>
            </div>
            {celestial && (
              <div className="flex items-center gap-1">
                <span className="text-2xs text-gray-400 shrink-0">Bodies</span>
                <span aria-hidden="true" className="w-1.5 h-1.5 shrink-0 rounded-full bg-purple-400" />
                <span className="text-xs text-gray-400">
                  {celestial.tierSummary || `${celestial.bodiesActive || 0}/${maxCelestialBodies || 10}`}
                </span>
              </div>
            )}
            {macroEnabled && macro && (
              <div className="flex items-center gap-1">
                <span className="text-2xs text-gray-400 shrink-0">Macro</span>
                <span aria-hidden="true" className={`w-1.5 h-1.5 shrink-0 rounded-full ${
                  macro.mode === 'ACCUMULATION' ? 'bg-blue-400' :
                  macro.mode === 'MARKUP' ? 'bg-green-400' :
                  macro.mode === 'DECLINE' ? 'bg-red-400' : 'bg-gray-500'
                }`} />
                <span className="text-xs text-gray-400">
                  {MACRO_COLORS[macro.mode]?.label || macro.mode}
                </span>
              </div>
            )}
            {minimumBuy && <MinimumBuyLine minimumBuy={minimumBuy} entryBlock={entryBlock} quoteCurrency={quoteCurrency} />}
            {dailyBuy && (
              <div className="flex items-center gap-1">
                <span aria-hidden="true" className={`w-1.5 h-1.5 shrink-0 rounded-full ${dailyBuy.reached ? 'bg-amber-400' : 'bg-gray-500'}`} />
                <span className={`text-xs ${dailyBuy.reached ? 'text-amber-300' : 'text-gray-400'}`}>
                  {dailyBuyStatus(dailyBuy, quoteCurrency)}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
