import { createContext, useContext } from 'react'

export const STATUS_URL = '/api/sentinel/status'
export const ALERTS_URL = '/api/sentinel/alerts'
export const ACTIVE_BANNER_ALERTS_URL = '/api/sentinel/alerts?activeOnly=true&severities=critical,warning'
export const SENTINEL_EVENTS = ['sentinel:alert', 'sentinel:status']

export const SentinelContext = createContext(null)

export function useSentinelContext() {
  return useContext(SentinelContext)
}
