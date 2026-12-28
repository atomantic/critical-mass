import { useEffect, useMemo } from 'react'
import { Link } from '../lib/router'
import { useOwnedResource } from '../hooks/useOwnedResource'
import { BANNER_PRIORITY } from '../utils/bannerPriority.mjs'
import { LEGACY_DCA_CHANGED_EVENT, describeLegacyDcaCounts } from '../utils/legacyDca.mjs'
import { useActiveLegacyDcaFund, useRegisterBanners } from './ui/bannerStackStore'

const EMPTY_FUNDS = []
const EMPTY_BANNERS = []

const fundKeyOf = (exchange, pair) => (
  exchange && pair ? `${String(exchange).toLowerCase()}/${pair}` : null
)

/**
 * Lists every fund that still holds unconverted Simple DCA records, from the
 * gateway's read-only inventory, and notes when the retired Simple DCA setting
 * is still enabled. Omits the active fund entry when LegacyDcaPanel is already
 * visible on that fund route, and registers into the shared BannerStack when
 * mounted inside App.
 */
export default function LegacyDcaBanner({ suppressedFund = null }) {
  // Only Convert DCA and a resolved placement change the records now; both
  // dispatch LEGACY_DCA_CHANGED_EVENT, so regime fills never trigger a re-read.
  const { data, error, reload } = useOwnedResource('/api/legacy-dca', {
    errorMessage: 'Could not load the Simple DCA inventory.',
  })
  const activePanelFund = useActiveLegacyDcaFund()

  useEffect(() => {
    const onChanged = () => { reload() }
    window.addEventListener(LEGACY_DCA_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(LEGACY_DCA_CHANGED_EVENT, onChanged)
  }, [reload])

  const suppressedKey = fundKeyOf(suppressedFund?.exchange, suppressedFund?.pair) || activePanelFund
  const allFunds = Array.isArray(data?.funds) ? data.funds : EMPTY_FUNDS
  const funds = useMemo(
    () => (suppressedKey
      ? allFunds.filter(fund => fundKeyOf(fund.exchange, fund.pair) !== suppressedKey)
      : allFunds),
    [allFunds, suppressedKey],
  )
  const flagSet = data?.simpleDcaEnabled === true
  // A refresh keeps the last good list on screen; a failed one hides it.
  const visible = Boolean(data && !error && (funds.length > 0 || flagSet))

  const section = useMemo(() => (visible ? (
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
          <p className="text-gray-300 text-xs mt-1">
            Simple DCA no longer trades these records. Check each fund&apos;s open orders on the exchange, stop the fund, then use Convert DCA on its dashboard.
          </p>
        </>
      )}
      {flagSet && (
        <p className="text-gray-300 text-xs mt-1">
          The retired Simple DCA setting is still enabled. It no longer does anything and can be removed once every fund is converted.
        </p>
      )}
    </section>
  ) : null), [visible, funds, flagSet])

  const items = useMemo(
    () => (section ? [{ id: 'legacy-dca-banner', priority: BANNER_PRIORITY.LEGACY_DCA_BANNER, label: 'Simple DCA conversion', element: section }] : EMPTY_BANNERS),
    [section],
  )

  const registered = useRegisterBanners('legacy-dca-banner', items)

  if (registered || !section) return null

  return (
    <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 pt-6">
      {section}
    </div>
  )
}
