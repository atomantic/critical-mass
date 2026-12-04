import React, { useEffect } from 'react'
import { Link } from '../lib/router'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { LEGACY_DCA_CHANGED_EVENT, describeLegacyDcaCounts } from '../utils/legacyDca.mjs'

/**
 * Lists every fund that still holds unconverted Simple DCA records, from the
 * gateway's read-only inventory, and says when the inert
 * `global.simpleDcaEnabled` flag is still set. Renders nothing while loading,
 * on a failed read, or when there is nothing to report. `fundKey` names the
 * selected fund, so switching funds re-reads the inventory.
 */
export default function LegacyDcaBanner({ fundKey = '' }) {
  // Only Convert DCA and a resolved placement change the records now; both
  // dispatch LEGACY_DCA_CHANGED_EVENT, so regime fills never trigger a re-read.
  const { data, error, reload } = useOwnedResource('/api/legacy-dca', {
    refreshKey: fundKey,
    errorMessage: 'Could not load the Simple DCA inventory.',
  })

  useEffect(() => {
    const onChanged = () => { reload() }
    window.addEventListener(LEGACY_DCA_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(LEGACY_DCA_CHANGED_EVENT, onChanged)
  }, [reload])

  const funds = Array.isArray(data?.funds) ? data.funds : []
  const flagSet = data?.simpleDcaEnabled === true
  // A refresh keeps the last good list on screen; a failed one hides it.
  if (!data || error || (funds.length === 0 && !flagSet)) return null

  return (
    <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 pt-6">
      <section aria-labelledby="legacy-dca-banner-heading" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3">
        <h2 id="legacy-dca-banner-heading" className="text-yellow-300 font-medium text-sm">
          {funds.length > 0 ? 'Simple DCA records need converting' : 'Simple DCA was removed'}
        </h2>
        {funds.length > 0 && (
          <>
            <ul className="text-gray-300 text-xs mt-1 space-y-0.5">
              {funds.map(({ exchange, pair, unreadable, ...counts }) => (
                <li key={`${exchange}/${pair}`}>
                  <Link to={`/${exchange}/${pair}`} className="text-blue-400 hover:text-blue-300 underline">{exchange}/{pair}</Link>
                  {': '}
                  {unreadable ? 'its Simple DCA state could not be read' : describeLegacyDcaCounts(counts)}
                </li>
              ))}
            </ul>
            <p className="text-gray-400 text-xs mt-1">
              Simple DCA no longer trades these records. Check each fund's open orders on the exchange, stop the fund, then use Convert DCA on its dashboard.
            </p>
          </>
        )}
        {flagSet && (
          <p className="text-gray-400 text-xs mt-1">
            <code className="text-gray-300">global.simpleDcaEnabled</code> is still set in config.json. It no longer does anything. Set it to false once every fund is converted.
          </p>
        )}
      </section>
    </div>
  )
}
