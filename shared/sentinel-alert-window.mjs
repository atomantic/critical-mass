/**
 * Sentinel alerts stay in the list until dismissed, but only alerts detected
 * within this window count as active (status totals and the global banner).
 */
export const SENTINEL_ACTIVE_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * @param {{ dismissed?: boolean, detectedAt?: string } | null | undefined} alert
 * @param {number} [now]
 * @returns {boolean}
 */
export const isActiveSentinelAlert = (alert, now = Date.now()) => {
  if (!alert || alert.dismissed) return false;
  const detectedMs = Date.parse(alert.detectedAt ?? '');
  return Number.isFinite(detectedMs) && now - detectedMs <= SENTINEL_ACTIVE_WINDOW_MS;
};
