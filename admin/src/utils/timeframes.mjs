// Canonical UpDown timeframe list, longest first. Views that want shortest
// first (or a subset) derive it from this one list.
export const TF_ORDER = ['1w', '1d', '4h', '2h', '1h', '30m', '15m', '10m', '5m', '3m', '1m']

// Canonical per-timeframe sentiment thresholds, aligned with signal-engine's
// baseline neutralThreshold (15) and strongThreshold (30) in signal-stability.js.
export const TF_DIRECTION_THRESHOLD = 15
export const TF_STRONG_THRESHOLD = 30

export const getTfDirection = (score) => {
  if (!Number.isFinite(score)) return 'neutral'
  if (score > TF_DIRECTION_THRESHOLD) return 'up'
  if (score < -TF_DIRECTION_THRESHOLD) return 'down'
  return 'neutral'
}

export const tfScoreToSignal = (score) => {
  if (!Number.isFinite(score)) return 'NEUTRAL'
  if (score > TF_STRONG_THRESHOLD) return 'STRONG_BUY'
  if (score > TF_DIRECTION_THRESHOLD) return 'BUY'
  if (score < -TF_STRONG_THRESHOLD) return 'STRONG_SELL'
  if (score < -TF_DIRECTION_THRESHOLD) return 'SELL'
  return 'NEUTRAL'
}
