import { apiPost, describeMutationFailure } from '../../utils/apiClient'

export const APP_QUOTES_URL = '/api/updown/app-quotes'

/** POSTs a quote body; resolves to the recorded (or previewed) quote, or throws with the server's reason. */
export async function recordAppQuote(body) {
  const res = await apiPost(APP_QUOTES_URL, body)
  if (!res.ok) throw new Error(describeMutationFailure(res, 'Could not record the quote'))
  return res.data.quote
}
