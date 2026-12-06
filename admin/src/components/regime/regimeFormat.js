// Display formatters shared by RegimeDashboard and its extracted sections.
import { formatDateTime } from '../../utils/format.mjs'

// Format timestamp as YYYY-MM-DD HH:MM:SS local time
export const formatTimestamp = (ts) => (ts ? formatDateTime(ts, 'localStamp') : '-')
