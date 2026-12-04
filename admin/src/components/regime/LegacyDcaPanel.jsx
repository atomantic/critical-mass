import RetryBanner from '../ui/RetryBanner'
import Button from '../ui/Button'
import React from 'react'
import { countLegacyDcaRecords, hasLegacyDcaRecords } from '../../../../shared/legacy-dca.mjs'
import { describeLegacyDcaCounts } from '../../utils/legacyDca.mjs'

// Offers Convert DCA while the fund still holds Simple DCA records, whatever
// its regime position. Convert DCA itself is unchanged: preview, confirm, and
// the engine-side refusals while running.
export default function LegacyDcaPanel({ isRunning, dcaState, dcaStateError, retryDcaState, handlePreviewConvert }) {
  // Only for an engine known to be stopped: an unread status is not "stopped".
  if (isRunning !== false) return null
  const counts = dcaState ? countLegacyDcaRecords(dcaState) : null
  const hasRecords = hasLegacyDcaRecords(counts)
  if (!dcaStateError && !hasRecords) return null

  return (
    <section aria-labelledby="legacy-dca-panel-heading" className="bg-yellow-900/40 border border-yellow-600/60 rounded-lg px-4 py-3">
      <h3 id="legacy-dca-panel-heading" className="text-yellow-300 font-medium text-sm">Simple DCA records need converting</h3>
      {hasRecords && (
        <>
          <p className="text-gray-300 text-xs mt-0.5">
            This fund still holds {describeLegacyDcaCounts(counts)}. Simple DCA no longer trades them. Check this fund's open orders on the exchange, then use Convert DCA.
          </p>
          {counts.pendingBuy > 0 && (
            <p className="text-gray-300 text-xs mt-0.5">
              A Simple DCA buy is still awaiting fill recovery, so Convert DCA will refuse until it is resolved. See "Simple DCA was removed" in the README.
            </p>
          )}
        </>
      )}
      {dcaStateError && (
        <RetryBanner
          variant="inline"
          className="mt-2"
          message={<>Could not check for DCA orders to upgrade: {dcaStateError}{' '}</>}
          onRetry={retryDcaState}
          size="xs"
        />
      )}
      {hasRecords && (
        <Button variant="primary" size="sm" className="mt-2 font-medium" onClick={handlePreviewConvert}>
          Convert DCA
        </Button>
      )}
    </section>
  )
}
