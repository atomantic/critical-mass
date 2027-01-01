import { START_LABELS, pendingStart } from '../../utils/startState.mjs'

// Contrast-verified (>= 4.5:1 WCAG 2.2 SC 1.4.3 / G18) semantic status badge
// palettes. Every tone explicitly pairs background, foreground, border (for
// Windows Forced Colors and SC 1.4.11), and optional decorative dot colors.
export const STATUS_BADGE_TONES = {
  running: {
    solid: 'bg-green-800 text-green-100 border-green-600/70',
    soft: 'bg-green-700/50 text-green-200 border-green-600/60',
    dot: 'bg-green-300',
  },
  dryRun: {
    solid: 'bg-purple-800 text-purple-100 border-purple-600/70',
    soft: 'bg-purple-600/50 text-purple-200 border-purple-500/60',
    dot: 'bg-purple-300',
  },
  draining: {
    solid: 'bg-yellow-800 text-yellow-100 border-yellow-600/70',
    soft: 'bg-yellow-700/50 text-yellow-200 border-yellow-600/60',
    dot: 'bg-yellow-300',
  },
  unreachable: {
    solid: 'bg-orange-800 text-orange-100 border-orange-600/70',
    soft: 'bg-orange-700/50 text-orange-200 border-orange-600/60',
    dot: 'bg-orange-300',
  },
  closed: {
    solid: 'bg-red-800 text-red-100 border-red-600/70',
    soft: 'bg-red-700/50 text-red-200 border-red-600/60',
    dot: 'bg-red-300',
  },
  stopped: {
    solid: 'bg-gray-700 text-gray-200 border-gray-500/70',
    soft: 'bg-gray-600/50 text-gray-300 border-gray-500/60',
    dot: 'bg-gray-300',
  },
  opportunity: {
    solid: 'bg-green-800 text-green-100 border-green-600/70',
    soft: 'bg-green-700/50 text-green-200 border-green-600/60',
    dot: 'bg-green-300',
  },
  dislocation: {
    solid: 'bg-yellow-800 text-yellow-100 border-yellow-600/70',
    soft: 'bg-yellow-700/50 text-yellow-200 border-yellow-600/60',
    dot: 'bg-yellow-300',
  },
  muted: {
    solid: 'bg-gray-700 text-gray-200 border-gray-500/70',
    soft: 'bg-gray-700 text-gray-200 border-gray-500/70',
    dot: 'bg-gray-300',
  },
  info: {
    solid: 'bg-blue-800 text-blue-100 border-blue-600/70',
    soft: 'bg-blue-900/50 text-blue-300 border-blue-700/60',
    dot: 'bg-blue-300',
  },
  indigo: {
    solid: 'bg-indigo-800 text-indigo-100 border-indigo-600/70',
    soft: 'bg-indigo-900/50 text-indigo-200 border-indigo-600/60',
    dot: 'bg-indigo-300',
  },
  warning: {
    solid: 'bg-amber-800 text-amber-100 border-amber-600/70',
    soft: 'bg-amber-900/60 text-amber-200 border-amber-600/60',
    dot: 'bg-amber-300',
  },
  cyan: {
    solid: 'bg-cyan-800 text-cyan-100 border-cyan-600/70',
    soft: 'bg-cyan-900/50 text-cyan-200 border-cyan-600/60',
    dot: 'bg-cyan-300',
  },
  harvest: {
    solid: 'bg-green-800 text-green-100 border-green-600/70',
    soft: 'bg-green-700/50 text-green-200 border-green-600/60',
    dot: 'bg-green-300',
  },
  caution: {
    solid: 'bg-yellow-800 text-yellow-100 border-yellow-600/70',
    soft: 'bg-yellow-700/50 text-yellow-200 border-yellow-600/60',
    dot: 'bg-yellow-300',
  },
  trend: {
    solid: 'bg-red-800 text-red-100 border-red-600/70',
    soft: 'bg-red-700/50 text-red-200 border-red-600/60',
    dot: 'bg-red-300',
  },
  healthy: {
    solid: 'bg-green-800 text-green-100 border-green-600/70',
    soft: 'bg-green-700/50 text-green-200 border-green-600/60',
    dot: 'bg-green-300',
  },
  degraded: {
    solid: 'bg-yellow-800 text-yellow-100 border-yellow-600/70',
    soft: 'bg-yellow-700/50 text-yellow-200 border-yellow-600/60',
    dot: 'bg-yellow-300',
  },
  stale: {
    solid: 'bg-amber-800 text-amber-100 border-amber-600/70',
    soft: 'bg-amber-900/60 text-amber-200 border-amber-600/60',
    dot: 'bg-amber-300',
  },
}

export const HEALTH_BADGE_TONES = {
  ACTIVE: 'healthy',
  SAFE: 'degraded',
  AUTH_DENIED: 'closed',
  STOPPED: 'closed',
  ENGINE_DOWN: 'unreachable',
}

export const REGIME_BADGE_TONES = {
  HARVEST: 'harvest',
  CAUTION: 'caution',
  TREND: 'trend',
}

export const MACRO_BADGE_TONES = {
  ACCUMULATION: 'info',
  RANGING: 'muted',
  MARKUP: 'harvest',
  DECLINE: 'trend',
}

export const AGGRESSIVENESS_BADGE_TONES = {
  conservative: 'healthy',
  moderate: 'info',
  aggressive: 'caution',
  maximum: 'trend',
}

const START_BADGES = {
  starting: { tone: 'info', pulse: true },
  retrying: { tone: 'warning', pulse: true },
  blocked: { tone: 'closed' },
}

/**
 * Resolve an engine/fund status descriptor into a semantic StatusBadge spec.
 *
 * A pending start outranks draining (a blocked fund must not look healthy) and
 * `isRunning`, which the fund list reports from the saved resume intent.
 *
 * @param {{ isRunning?: boolean, isDryRun?: boolean, lifecycle?: string, engineDown?: boolean, startup?: { state?: string } | null }} state
 * @param {{ closedFirst?: boolean, closedTone?: 'closed' | 'muted', stoppedLabel?: string }} [options]
 * @returns {{ label: string, tone: keyof typeof STATUS_BADGE_TONES, pulse?: boolean }}
 */
export function getEngineStatusBadge(
  { isRunning, isDryRun, lifecycle, engineDown, startup } = {},
  { closedFirst = false, closedTone = 'closed', stoppedLabel = 'Stopped' } = {},
) {
  if (closedFirst && lifecycle === 'closed') {
    return { label: 'Closed', tone: closedTone }
  }
  if (engineDown) {
    return { label: 'Unreachable', tone: 'unreachable' }
  }
  if (pendingStart(startup) && lifecycle !== 'closed') {
    return { label: START_LABELS[startup.state], ...START_BADGES[startup.state] }
  }
  if (lifecycle === 'draining') {
    return { label: 'Draining', tone: 'draining', pulse: true }
  }
  if (lifecycle === 'closed') {
    return { label: 'Closed', tone: closedTone }
  }
  if (isRunning) {
    return isDryRun
      ? { label: 'Dry-Run', tone: 'dryRun', pulse: true }
      : { label: 'Running', tone: 'running', pulse: true }
  }
  return { label: stoppedLabel, tone: 'stopped' }
}
