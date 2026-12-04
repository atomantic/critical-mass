import { memo, useMemo } from 'react'
import { TIER_COLORS, TIER_EMOJIS, TIER_ORDER } from '../../../../shared/celestial-tiers.mjs'
import { plural } from '../../utils/plural.mjs'

// Static 2D stand-in for the 3D celestial scene. Pages that list many systems
// (Overview fund cards, Systems tier cards) use it so they open zero WebGL
// contexts (Overview also never downloads the Three.js chunk); interactive 3D lives on
// RegimeDashboard and the single Systems showcase canvas.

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

/** One tier's glyph: a glowing disc (with a ring for black holes/planets). */
export const TierGlyph = memo(({ tier, size = 96, className }) => {
  const color = TIER_COLORS[tier] ?? '#9ca3af'
  const r = (TIER_RADIUS[tier] ?? 4) * 3.2
  return (
    <svg
      role="img" aria-label={`${tierLabel(tier)} body preview`} viewBox="-50 -50 100 100"
      width={size} height={size} className={className}
    >
      <defs>
        <radialGradient id={`glyph-${tier}`}>
          <stop offset="0%" stopColor="#fff" stopOpacity={tier === 'black_hole' ? 0 : 0.9} />
          <stop offset="55%" stopColor={tier === 'black_hole' ? '#000' : color} />
          <stop offset="100%" stopColor={color} stopOpacity="0.15" />
        </radialGradient>
      </defs>
      <circle r={r * 1.45} fill={color} opacity="0.12" />
      <circle r={r} fill={`url(#glyph-${tier})`} stroke={tier === 'black_hole' ? color : 'none'} strokeWidth="2" />
      {(tier === 'planet' || tier === 'galaxy' || tier === 'black_hole') && (
        <ellipse rx={r * 1.8} ry={r * 0.5} fill="none" stroke={color} strokeOpacity="0.6" strokeWidth="1.5" transform="rotate(-20)" />
      )}
    </svg>
  )
})

const CelestialMiniature = ({ celestial }) => {
  const bodies = celestial?.bodies
  const { counts, rings, label } = useMemo(() => {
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
    const parts = present.map(tier => `${counts[tier]} ${tierLabel(tier)}`)
    return { counts, rings, label: `Celestial system: ${parts.join(', ')}` }
  }, [bodies])

  const total = bodies?.length ?? 0
  return (
    <div className="rounded-sm bg-gray-900 p-2">
      <svg role="img" aria-label={label} viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} className="w-full" style={{ aspectRatio: '16/10' }}>
        {rings.map(({ tier, rx, ry }) => rx > 0 && (
          <ellipse key={`ring-${tier}`} cx={CX} cy={CY} rx={rx} ry={ry} fill="none" stroke={TIER_COLORS[tier]} strokeOpacity="0.25" strokeWidth="0.5" />
        ))}
        {rings.map(({ tier, dots }) => dots.map((dot, i) => (
          <g key={`${tier}-${i}`}>
            <circle cx={dot.x} cy={dot.y} r={(TIER_RADIUS[tier] ?? 3) * 1.6} fill={TIER_COLORS[tier]} opacity="0.15" />
            <circle cx={dot.x} cy={dot.y} r={TIER_RADIUS[tier] ?? 3} fill={TIER_COLORS[tier]} stroke={tier === 'black_hole' ? '#fff' : 'none'} strokeWidth="0.5" />
          </g>
        )))}
      </svg>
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
