// @ts-check
/** Pause reasons that hold UpDown until the operator resolves the price source. */
const UPDOWN_SOURCE_HOLDS = new Set(['source-mismatch', 'setting-unreadable']);

/**
 * Evaluate UpDown (in-process) health. A price source hold is degraded, with its reason.
 */
const summarizeUpDown = (s) => {
  const running = !!s?.running;
  const priceFresh = s?.priceFresh !== false;
  const hold = running && UPDOWN_SOURCE_HOLDS.has(s?.pauseReason) ? s.pauseReason : null;
  return {
    status: !running ? 'stopped' : (priceFresh && !hold ? 'ok' : 'degraded'),
    reason: hold,
    running,
    priceFresh: running ? priceFresh : null,
    priceAgeMs: s?.priceAgeMs ?? null,
    lastPrice: s?.lastPrice || null,
    latestSignal: s?.latestSignal?.type || null,
  };
};

module.exports = { summarizeUpDown };
