import StatusBadge from './ui/StatusBadge'
import { buildActiveTriageBadges, buildUnavailableBadge } from '../utils/fleetTriageBadges.mjs'

export function FleetUnavailableBadge({ card, className = '' }) {
  const badge = buildUnavailableBadge(card)
  return (
    <StatusBadge
      tone={badge.tone}
      appearance="soft"
      size="pill"
      className={className}
      to={badge.to}
      title={badge.title}
      aria-label={badge.ariaLabel}
      role={badge.role}
    >
      {badge.label}
    </StatusBadge>
  )
}

export function FleetTriageBadges({ card, size = 'default', includeStale = false }) {
  const badges = buildActiveTriageBadges(card, { includeStale })
  return (
    <>
      {badges.map((badge) => (
        <StatusBadge
          key={badge.key}
          tone={badge.tone}
          appearance="soft"
          size={size}
          to={badge.to}
          title={badge.title}
          aria-label={badge.ariaLabel}
        >
          {badge.label}
        </StatusBadge>
      ))}
    </>
  )
}
