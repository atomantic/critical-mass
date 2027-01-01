import { formatDuration, formatPrice } from './format.mjs'
import { HEALTH_COLORS, REGIME_COLORS } from '../components/regime/regimeStyles.js'

// A refused ladder plan's reason (src/regime/ladder-admission.js) on the page.
const LADDER_HOLD_LABELS = {
  asset_cap: 'asset cap',
  open_orders_limit: 'open order limit',
  cycle_buys_limit: 'cycle buy limit',
  macro_paused: 'macro pause',
  empty_ladder: 'no ladder rungs above the floor',
}

/**
 * Why the engine is not buying right now, from a regime status payload.
 * Reads the answers of src/regime/regime-entry.js and returns the first that
 * applies as a short phrase, or null when nothing blocks.
 *
 * A stopped or unreachable engine is not buying whatever its gates say, and the
 * engine badge already says so: only a stuck placement is still reported.
 *
 * @param {object|null|undefined} status
 * @param {{maxCycleBuys?: number}} [config] - defaults to the status's own config
 * @param {number} [now]
 * @returns {string|null}
 */
export function deriveEntryBlock(status, config = status?.config, now = Date.now()) {
  if (!status) return null
  const { lifecycle, risk, pause, position, placementIntents, health, regime, entryMode, entryGate } = status
  const stuckPlacement = placementIntents?.some(intent => intent?.needsAttention)
    ? 'unresolved order placement'
    : null
  if (status.isRunning === false) return stuckPlacement
  // Ladders rest through spread pauses and flash moves; only single orders wait.
  const reactive = entryMode !== 'ladder' || entryGate?.singleOrders === true

  const state = lifecycle?.lifecycle
  if (state === 'draining' || state === 'closed') return `fund ${state}`
  if (risk?.isDrawdownPaused) return 'drawdown pause'
  if (reactive && pause?.spreadPaused && pause.spreadPausedUntil > now) {
    return `spread pause (${Math.ceil((pause.spreadPausedUntil - now) / 1000)}s)`
  }
  const maxCycleBuys = config?.maxCycleBuys ?? status.config?.maxCycleBuys
  if (maxCycleBuys != null && position?.cycleBuys >= maxCycleBuys) return 'cycle buy limit'
  if (entryGate?.assetCapReached) return 'asset cap'
  if (entryGate?.capitalCapReached) return 'capital cap'
  // A resting ladder is not stopped by the daily limit.
  if (reactive && entryGate?.dailyBuy?.reached) return 'daily buy limit'
  if (stuckPlacement) return stuckPlacement
  const mode = health?.mode
  if (mode && mode !== 'ACTIVE') return HEALTH_COLORS[mode]?.label || mode
  if (entryGate?.sizeIsZero && regime?.mode) return `${REGIME_COLORS[regime.mode]?.label || regime.mode} regime`
  if (entryGate?.insufficientFundsUntil > now) {
    return `insufficient funds (${Math.ceil((entryGate.insufficientFundsUntil - now) / 1000)}s)`
  }
  if (entryGate?.insufficientFunds) return 'insufficient funds'
  if (entryGate?.rejectedUntil > now) {
    return `order rejected (${Math.ceil((entryGate.rejectedUntil - now) / 1000)}s)`
  }
  if (entryGate?.macroPaused) return 'macro pause'
  if (reactive && entryGate?.scalingDisabled) return 'flash move pause'
  const hold = reactive ? entryGate?.spacingHold : null
  if (hold?.reason === 'gap') return `too close to a position at ${formatPrice(hold.nearPrice)}`
  if (hold?.reason === 'unsold_wait' && hold.until > now) {
    return `last buy not sold (${formatDuration(hold.until - now, 'roundedMinutes')})`
  }
  // A ladder fund waits for its history before it buys anything, single orders too.
  if (entryMode === 'ladder' && entryGate?.ladderHistoryPending) return 'waiting for price history'
  const ladderHold = reactive ? null : entryGate?.ladderHold
  if (ladderHold?.until > now) return LADDER_HOLD_LABELS[ladderHold.reason] ?? ladderHold.reason
  return null
}
