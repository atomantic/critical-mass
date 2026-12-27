// Shared timezone-aware Intl.DateTimeFormat cache for Admin utilities.
// Detects host timezone changes via:
// 1. Immediate checks on Node `process.env.TZ` and current UTC offset shifts.
// 2. Bounded periodic re-resolution of `Intl.DateTimeFormat().resolvedOptions().timeZone`
//    so browser switches between zones with equal current offsets (which can still
//    differ on historical dates) are picked up without fixed-year offset probes.

const TIME_ZONE_REFRESH_MS = 10_000
const offsetProbeDate = new Date(0)

let cachedEnvTz
let cachedCurrentOffset = NaN
let cachedTimeZone = null
let lastZoneCheckAt = -Infinity
let zoneVersion = 0

function readEnvTz() {
  return globalThis.process?.env?.TZ
}

function readResolvedTimeZone() {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone
}

/**
 * Return the current host IANA time zone ID, bumping the internal version
 * whenever the resolved zone changes. Steady-state calls within the refresh
 * window with an unchanged offset and `process.env.TZ` allocate zero Intl
 * instances.
 */
export function getLocalTimeZone() {
  const now = Date.now()
  const envTz = readEnvTz()
  offsetProbeDate.setTime(now)
  const currentOffset = offsetProbeDate.getTimezoneOffset()
  const dueForPeriodicRefresh = now < lastZoneCheckAt || (now - lastZoneCheckAt) >= TIME_ZONE_REFRESH_MS

  if (
    cachedTimeZone === null ||
    envTz !== cachedEnvTz ||
    currentOffset !== cachedCurrentOffset ||
    dueForPeriodicRefresh
  ) {
    const nextTimeZone = readResolvedTimeZone()
    cachedEnvTz = envTz
    cachedCurrentOffset = currentOffset
    lastZoneCheckAt = now
    if (nextTimeZone !== cachedTimeZone) {
      cachedTimeZone = nextTimeZone
      zoneVersion += 1
    }
  }

  return cachedTimeZone
}

/**
 * Create a timezone-aware cached `Intl.DateTimeFormat` accessor for a fixed
 * locale and options object. Warmed once on creation and rebuilt lazily
 * whenever `getLocalTimeZone()` observes a resolved timezone change.
 */
export function createCachedDateTimeFormatter(locale, options) {
  getLocalTimeZone()
  let formatter = new Intl.DateTimeFormat(locale, options)
  let formatterVersion = zoneVersion

  return () => {
    getLocalTimeZone()
    if (formatterVersion !== zoneVersion) {
      formatter = new Intl.DateTimeFormat(locale, options)
      formatterVersion = zoneVersion
    }
    return formatter
  }
}
