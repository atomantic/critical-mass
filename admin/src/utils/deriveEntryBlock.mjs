/**
 * Why the engine is not buying right now, from a regime status payload.
 * Mirrors the gates in src/regime/regime-entry.js and returns the first that
 * applies as a short phrase, or null when nothing blocks.
 *
 * A STOPPED or unreachable engine is not reported here: the engine badge
 * already says so.
 *
 * @param {object|null|undefined} status
 * @param {{maxCycleBuys?: number, trendScale?: number|string}} [config] - defaults to the status's own config
 * @param {number} [now]
 * @returns {string|null}
 */
export function deriveEntryBlock(status, config = status?.config, now = Date.now()) {
  if (!status) return null
  const { lifecycle, risk, pause, position, placementIntents, health, regime, entryMode, entryGate } = status
  // Ladders rest through spread pauses and flash moves; only single orders wait.
  const reactive = entryMode !== 'ladder'

  const state = lifecycle?.lifecycle
  if (state === 'draining' || state === 'closed') return `fund ${state}`
  if (risk?.isDrawdownPaused) return 'drawdown pause'
  if (reactive && pause?.spreadPaused && pause.spreadPausedUntil > now) {
    return `spread pause (${Math.ceil((pause.spreadPausedUntil - now) / 1000)}s)`
  }
  const maxCycleBuys = config?.maxCycleBuys ?? status.config?.maxCycleBuys
  if (maxCycleBuys != null && position?.cycleBuys >= maxCycleBuys) return 'cycle buy limit'
  if (placementIntents?.some(intent => intent?.needsAttention)) return 'unresolved order placement'
  const mode = health?.mode
  if (mode && !['ACTIVE', 'STOPPED', 'ENGINE_DOWN'].includes(mode)) return `health ${mode}`
  const trendScale = config?.trendScale ?? status.config?.trendScale
  if (regime?.mode === 'TREND' && trendScale != null && !(Number(trendScale) > 0)) return 'TREND regime'
  if (entryGate?.insufficientFundsUntil > now) {
    return `insufficient funds (${Math.ceil((entryGate.insufficientFundsUntil - now) / 1000)}s)`
  }
  if (entryGate?.macroPaused) return 'macro pause'
  if (reactive && entryGate?.scalingDisabled) return 'flash move pause'
  return null
}
