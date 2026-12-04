import { apiPut } from './apiClient.js'
import { describeConfigSaveError } from './configSaveError.mjs'

/**
 * The one admin write path for a fund's config: `PUT /api/:exchange/config`.
 * Regime values travel under `regime`, fund-level toggles at the top level
 * (`{ dryRun }`, `{ enabled }`, `{ regime: { enabled } }`).
 *
 * Resolves (never throws for an HTTP or network failure) to
 * `{ kind, message, config, status, data }`:
 * - `applied`: saved and live. Status ok, `success` true, `applied` not false and no `restartRequired`.
 * - `notApplied`: saved to disk (`persisted: true`) but the live engine did not take it: the 503 path, or a
 *   `restartRequired` reply.
 * - `rejected`: the server refused the values with `errors[]`; the draft can be fixed.
 * - `failed`: anything else, including a reply that was never read (status 0).
 * `message` is the operator-facing reason (empty when applied), `config` the nested fund config the
 * server saved (or null) and `data` the raw reply body for callers that read `errors[]`.
 */
export async function saveFundConfig(exchange, pairQuery, body) {
  const res = await apiPut(`/api/${exchange}/config${pairQuery || ''}`, body, { allowEmpty: true })
  const data = res.data
  const config = data?.config && typeof data.config === 'object' ? data.config : null
  const applied = res.ok && data?.success === true && data.applied !== false && data.restartRequired !== true
  if (applied) return { kind: 'applied', message: '', config, status: res.status, data }
  // A reply that was never read has no body; the client's own message stands in for it.
  const described = res.status
    ? describeConfigSaveError(res.status, data)
    : describeConfigSaveError(null, { message: res.error })
  return { kind: described.kind, message: described.message, config, status: res.status, data }
}
