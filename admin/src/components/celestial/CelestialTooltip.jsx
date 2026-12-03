import { formatPriceByMagnitude, formatUsd } from '../../utils/format.mjs'
import Html from './Html'
import { TIER_EMOJIS } from './celestialConstants'

/**
 * HTML overlay tooltip shown on hover over a celestial body
 */
const CelestialTooltip = ({ body, position, maxUsdcDeployed, baseCurrency = 'BTC' }) => {
  const emoji = TIER_EMOJIS[body.tier] || '🛰️'
  const pnlPercent = body.avgPrice > 0 && body.tpPrice > 0
    ? ((body.tpPrice - body.avgPrice) / body.avgPrice * 100).toFixed(2)
    : '—'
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
          <div>{baseCurrency}: <span className="text-orange-400 font-mono">{body.assetQty?.toFixed(6)}</span></div>
          <div>Cost: <span className="text-white font-mono">{formatUsd(body.costBasis, { grouping: false })}</span></div>
          <div>Avg: <span className="text-white font-mono">{formatPriceByMagnitude(body.avgPrice, { usd: true })}</span></div>
          {body.tpPrice > 0 && (
            <div>TP: <span className="text-purple-400 font-mono">{formatPriceByMagnitude(body.tpPrice, { usd: true })}</span> <span className="text-green-400">+{pnlPercent}%</span></div>
          )}
        </div>
      </div>
    </Html>
  )
}

export default CelestialTooltip
