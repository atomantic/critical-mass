import { apiGet } from '../utils/apiClient'
import { useOwnedResource } from './useOwnedResource'

const url = '/api/updown/up-dip'
const readUpDip = async options => {
  const result = await apiGet(url, options)
  return {
    ...result,
    ok: result.ok && result.data?.success,
    error: result.data?.error || 'Up dip recommendations unavailable.',
  }
}

export default function useUpDip(enabled) {
  const { data, error, reload } = useOwnedResource(readUpDip, {
    events: ['updown:up-dip'],
    rooms: ['updown'],
    enabled,
    minIntervalMs: 5000,
    refreshOnFocus: false,
  })

  return { data, error, load: reload }
}
