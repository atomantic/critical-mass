import { apiGet } from './apiClient.js'

// Ownership fence for overlapping dashboard reads (#508).
//
// Dashboards refresh the same snapshot from several triggers at once — initial
// load, an interval/marker poll, and post-action refreshes. Without sequencing,
// whichever response lands last wins, so a slow *older* request can overwrite a
// newer snapshot (a fresh fill disappearing from Filled Orders, or a stopped
// UpDown service flipping back to Running after a successful Stop).
//
// Each owner is created per mount and hands out a monotonically increasing
// generation token before the first await. Only the newest token may commit,
// and every await boundary (transport + JSON parse) is re-checked because a
// newer read can start in between. Superseded requests are also aborted, so the
// browser stops work nobody will read.

export const createRequestOwner = ({
  fetchImpl,
  readImpl,
  createAbortController = () => new AbortController(),
} = {}) => {
  const state = { generation: 0, controller: null }
  const readResponse = readImpl ?? (fetchImpl ? null : apiGet)

  const owns = (token) => state.generation === token

  // Drop authority over any in-flight read: the bumped generation invalidates
  // every outstanding token and the transport is aborted.
  const invalidate = () => {
    state.generation += 1
    state.controller?.abort()
    state.controller = null
  }

  // Take authority for a new read. Synchronous, and called before the first
  // await so no continuation can slip in ahead of the claim.
  const claim = () => {
    invalidate()
    state.controller = createAbortController()
    return state.generation
  }

  /**
   * Owned JSON read.
   *
   * Resolves to `{ owned, ok, data, token, signal }`. Keep the captured token
   * and signal for follow-up awaits, and check `owns(token)` before committing.
   * `owned` is false when a newer read (or
   * `invalidate()`) superseded this one at any await boundary — callers must
   * commit nothing in that case, including loading/error resets, so an obsolete
   * request cannot clear newer state. Network failures, non-OK responses and
   * unparseable bodies resolve with `data: null` rather than throwing.
   * The default client also supplies the HTTP status and operator-facing error.
   */
  const read = async (url, options = {}) => {
    const token = claim()
    const signal = state.controller?.signal
    if (readResponse) {
      const result = await readResponse(url, { ...options, signal }).catch(() => null)
      if (!owns(token)) return { owned: false, ok: false, data: null, token, signal }
      const ok = result?.ok === true
      const data = readImpl || ok ? result?.data ?? null : null
      return { ...result, owned: true, ok, data, token, signal }
    }
    const response = await fetchImpl(url, { ...options, signal }).catch(() => null)
    if (!owns(token)) return { owned: false, ok: false, data: null, token, signal }

    const ok = response?.ok === true
    const data = ok ? await response.json().catch(() => null) : null
    if (!owns(token)) return { owned: false, ok: false, data: null, token, signal }

    return { owned: true, ok, data, token, signal }
  }

  return { read, claim, owns, invalidate, getSignal: () => state.controller?.signal }
}
