import { memo, useMemo } from 'react'
import { TIER_COLORS, TIER_EMOJIS, TIER_ORDER } from '../../../../shared/celestial-tiers.mjs'
import { plural } from '../../utils/plural.mjs'

// Static 2D SVG diagram of a fund's celestial hierarchy. Overview fund cards,
// PositionCard, and the default RegimeDashboard view use it so initial loads
// open zero WebGL contexts and download zero Three.js code.

const VIEW_W = 160
const VIEW_H = 100
const CX = VIEW_W / 2
const CY = VIEW_H / 2

// Dot radius per tier, larger tiers read bigger (mirrors the 3D size ordering).
const TIER_RADIUS = {
  black_hole: 9, galaxy: 7.5, nebula: 7, hypergiant: 6.5, sun: 6,
  planet: 4.5, moon: 3.5, asteroid: 2.5, satellite: 2,
}

const tierLabel = (tier) => tier.replace('_', ' ')

const CelestialMiniature = ({ celestial, incomingCount = 0, showLegend = true }) => {
  const bodies = celestial?.bodies
  const { counts, rings, incomingRing, label } = useMemo(() => {
    const list = bodies ?? []
    const counts = {}
    for (const body of list) counts[body.tier] = (counts[body.tier] || 0) + 1
    const present = TIER_ORDER.filter(tier => counts[tier])
    const rings = present.map((tier, ringIndex) => {
      // The innermost tier sits at the centre; others spread over elliptical orbits.
      const n = counts[tier]
      const rx = ringIndex === 0 ? (n > 1 ? 10 : 0) : 14 + ringIndex * ((CX - 20) / Math.max(present.length, 2))
      const ry = rx * 0.55
      const dots = Array.from({ length: n }, (_, i) => {
        const angle = (i / n) * Math.PI * 2 + ringIndex * 0.9
        return { x: CX + rx * Math.cos(angle), y: CY + ry * Math.sin(angle) }
      })
      return { tier, rx, ry, dots }
    })
    let incomingRing = null
    if (incomingCount > 0) {
      const rx = CX - 8
      const ry = rx * 0.55
      const visible = Math.min(incomingCount, 12)
      const dots = Array.from({ length: visible }, (_, i) => {
        const angle = (i / visible) * Math.PI * 2 + 0.4
        return { x: CX + rx * Math.cos(angle), y: CY + ry * Math.sin(angle) }
      })
      incomingRing = { rx, ry, dots }
    }
    const parts = present.map(tier => `${counts[tier]} ${tierLabel(tier)}`)
    if (incomingCount > 0) parts.push(plural(incomingCount, 'incoming buy order'))
    const summary = parts.length > 0
      ? parts.join(', ')
      : list.length > 0 ? plural(list.length, 'body', 'bodies') : 'no bodies yet'
    return { counts, rings, incomingRing, label: `Celestial system: ${summary}` }
  }, [bodies, incomingCount])

  const svg = (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
      className={showLegend ? 'w-full' : 'w-full h-full block'}
      style={showLegend ? { aspectRatio: '16/10' } : undefined}
    >
      {rings.map(({ tier, rx, ry }) => rx > 0 && (
        <ellipse key={`ring-${tier}`} cx={CX} cy={CY} rx={rx} ry={ry} fill="none" stroke={TIER_COLORS[tier]} strokeOpacity="0.25" strokeWidth="0.5" />
      ))}
      {incomingRing && (
        <ellipse cx={CX} cy={CY} rx={incomingRing.rx} ry={incomingRing.ry} fill="none" stroke="#9ca3af" strokeOpacity="0.3" strokeWidth="0.5" strokeDasharray="2 2" />
      )}
      {rings.map(({ tier, dots }) => dots.map((dot, i) => (
        <g key={`${tier}-${i}`}>
          <circle cx={dot.x} cy={dot.y} r={(TIER_RADIUS[tier] ?? 3) * 1.6} fill={TIER_COLORS[tier]} opacity="0.15" />
          <circle cx={dot.x} cy={dot.y} r={TIER_RADIUS[tier] ?? 3} fill={TIER_COLORS[tier]} stroke={tier === 'black_hole' ? '#fff' : 'none'} strokeWidth="0.5" />
        </g>
      )))}
      {incomingRing?.dots.map((dot, i) => (
        <circle key={`incoming-${i}`} cx={dot.x} cy={dot.y} r={2} fill="none" stroke="#9ca3af" strokeWidth="0.75" />
      ))}
    </svg>
  )

  if (!showLegend) return svg

  const total = bodies?.length ?? 0
  return (
    <div className="rounded-sm bg-gray-900 p-2">
      {svg}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-400">
        <span className="text-cyan-400 font-mono">{plural(total, 'body', 'bodies')}</span>
        {TIER_ORDER.filter(tier => counts[tier]).map(tier => (
          <span key={tier}>{TIER_EMOJIS[tier]} {counts[tier]} {tierLabel(tier)}</span>
        ))}
      </div>
    </div>
  )
}

export default memo(CelestialMiniature)
