import { quoteFormatters, formatAsset, formatDuration } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { plural } from '../../utils/plural.mjs'
import { unrealizedAt } from '../../../../shared/mark-to-market.mjs'
import Html from './Html'
import { TIER_EMOJIS } from './celestialConstants'
import { useLivePriceValue } from './livePrice'
import { useNow } from '../../hooks/useNow'

const DAY_MS = 86_400_000

const TARGET_MODE_LABELS = { markup: 'Markup', recovery: 'Recovery', manual: 'Manual' }

const formatTargetMode = (body) => {
  const label = TARGET_MODE_LABELS[body.targetMode]
  if (!label) return null
  const source = body.targetMode === 'recovery' ? body.recovery?.source : null
  return source ? `${label} (${source})` : label
}

// createdAt is epoch ms; older state may carry an ISO string.
const bodyBirth = (createdAt) => {
  const born = typeof createdAt === 'string' ? Date.parse(createdAt) : createdAt
  return Number.isFinite(born) && born > 0 ? born : null
}

const formatBodyAge = (ageMs) =>
  ageMs >= DAY_MS ? `${Math.floor(ageMs / DAY_MS)}d` : formatDuration(ageMs, 'age')

// Its own component so the shared clock re-renders only this text, even while the price is flat.
const BodyAge = ({ born }) => {
  const now = useNow()
  return `age ${formatBodyAge(now - born)}`
}

/**
 * HTML overlay tooltip shown on hover over a celestial body. Follows the live
 * price (only the pinned tooltip re-renders on a tick, never the scene).
 */
const CelestialTooltip = ({ body, position, maxUsdcDeployed, baseCurrency = 'BTC', quoteCurrency, livePrice }) => {
  const price = useLivePriceValue(livePrice)
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const emoji = TIER_EMOJIS[body.tier] || '🛰️'
  const tpPercent = body.tpPercent
  const capitalPct = maxUsdcDeployed > 0
    ? ((body.costBasis / maxUsdcDeployed) * 100).toFixed(1)
    : '—'
  // Same formula the server values the held position with (shared/mark-to-market.mjs)
  const unrealized = unrealizedAt(body.assetQty, body.costBasis, price)
  const hasTpOrder = Boolean(body.tpOrderId) && body.tpPrice > 0
  const toTpPct = hasTpOrder && price > 0 ? ((body.tpPrice - price) / price) * 100 : null
  const targetMode = formatTargetMode(body)
  const buyCount = body.buyOrders?.length
  const born = bodyBirth(body.createdAt)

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
          {livePrice && (
            <div>Unrealized: {unrealized == null
              ? <span className="text-gray-400">—</span>
              : <span className={`font-mono ${pnlColorClass(unrealized)}`}>{formatMoney(unrealized, { signed: true })}</span>}
            </div>
          )}
          {!body.tpOrderId ? (
            <div className="text-red-400">No sell order</div>
          ) : body.tpPrice > 0 && (
            <div>TP: <span className="text-purple-400 font-mono">{formatPrice(body.tpPrice)}</span> <span className="text-green-400">{tpPercent == null ? '—' : `${Number(tpPercent) >= 0 ? '+' : ''}${tpPercent}%`}</span></div>
          )}
          {toTpPct != null && (
            <div>To TP: <span className="text-white font-mono">{toTpPct > 0 ? `+${toTpPct.toFixed(2)}%` : 'at target'}</span></div>
          )}
          {targetMode && <div>Target: <span className="text-white">{targetMode}</span></div>}
          {(buyCount > 0 || born) && (
            <div className="text-gray-400">
              {buyCount > 0 && plural(buyCount, 'buy')}
              {buyCount > 0 && born && ' · '}
              {born && <BodyAge born={born} />}
            </div>
          )}
        </div>
      </div>
    </Html>
  )
}

export default CelestialTooltip
