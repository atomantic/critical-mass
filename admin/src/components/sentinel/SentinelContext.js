import { createContext, useContext } from 'react'

export const STATUS_URL = '/api/sentinel/status'
export const ALERTS_URL = '/api/sentinel/alerts'
export const BANNER_ALERT_LIMIT = 10
export const SENTINEL_ALERT_PAGE_LIMIT = 50
export const ACTIVE_BANNER_ALERTS_URL = `${ALERTS_URL}?activeOnly=true&severities=critical,warning&limit=${BANNER_ALERT_LIMIT}`
export const ACTIVE_CRITICAL_BANNER_ALERTS_URL = `${ALERTS_URL}?activeOnly=true&severities=critical&limit=${BANNER_ALERT_LIMIT}`
export const SENTINEL_EVENTS = ['sentinel:alert', 'sentinel:status']
export const SENTINEL_ALERT_EVENTS = ['sentinel:alert']
export const alertPageUrl = (offset = 0) => offset
  ? `${ALERTS_URL}?limit=${SENTINEL_ALERT_PAGE_LIMIT}&offset=${offset}`
  : `${ALERTS_URL}?limit=${SENTINEL_ALERT_PAGE_LIMIT}`

export const SentinelContext = createContext(null)

export function useSentinelContext() {
  return useContext(SentinelContext)
}
