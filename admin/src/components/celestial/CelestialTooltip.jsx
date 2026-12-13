import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import Html from './Html'
import { TIER_EMOJIS } from './celestialConstants'

/**
 * HTML overlay tooltip shown on hover over a celestial body
 */
const CelestialTooltip = ({ body, position, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency }) => {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const emoji = TIER_EMOJIS[body.tier] || '🛰️'
  const tpPercent = body.tpPercent
  const capitalPct = maxUsdcDeployed > 0
    ? ((body.costBasis / maxUsdcDeployed) * 100).toFixed(1)
    : '—'

  return (
    <Html position={position} style={{ pointerEvents: 'none' }}>
      <div className="bg-gray-900/95 border border-gray-600 rounded-lg px-3 py-2 text-xs whitespace-nowrap shadow-xl backdrop-blur-xs" style={{ transform: 'translateY(-60px)' }}>
        <div className="font-medium text-white mb-1">
          {emoji} {body.tier.replace('_', ' ')}
          {body.mergeCount > 0 && <span className="text-gray-400 ml-1">×{body.mergeCount + 1}</span>}
          <span className="text-cyan-400 ml-1">{capitalPct}%</span>
        </div>
        <div className="space-y-0.5 text-gray-300">
          <div>{baseCurrency}: <span className="text-orange-400 font-mono">{formatAsset(body.assetQty)}</span></div>
          <div>Cost: <span className="text-white font-mono">{formatMoney(body.costBasis)}</span></div>
          <div>Avg: <span className="text-white font-mono">{formatPrice(body.avgPrice)}</span></div>
          {!body.tpOrderId ? (
            <div className="text-red-400">No sell order</div>
          ) : body.tpPrice > 0 && (
            <div>TP: <span className="text-purple-400 font-mono">{formatPrice(body.tpPrice)}</span> <span className="text-green-400">{tpPercent == null ? '—' : `${Number(tpPercent) >= 0 ? '+' : ''}${tpPercent}%`}</span></div>
          )}
        </div>
      </div>
    </Html>
  )
}

export default CelestialTooltip
