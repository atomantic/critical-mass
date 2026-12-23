import { formatDuration } from '../../utils/format.mjs'

const DAY_MS = 86_400_000

const TARGET_MODE_LABELS = { markup: 'Markup', recovery: 'Recovery', manual: 'Manual' }

export const formatTargetMode = (body) => {
  const label = TARGET_MODE_LABELS[body?.targetMode]
  if (!label) return null
  const source = body.targetMode === 'recovery' ? body.recovery?.source : null
  return source ? `${label} (${source})` : label
}

// createdAt is epoch ms; older state may carry an ISO string.
export const bodyBirth = (createdAt) => {
  const born = typeof createdAt === 'string' ? Date.parse(createdAt) : createdAt
  return Number.isFinite(born) && born > 0 ? born : null
}

export const formatBodyAge = (ageMs) =>
  ageMs >= DAY_MS ? `${Math.floor(ageMs / DAY_MS)}d` : formatDuration(ageMs, 'age')
