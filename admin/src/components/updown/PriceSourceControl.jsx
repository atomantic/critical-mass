import { formatUsd } from '../../utils/format.mjs'
import { memo, useCallback, useId, useState } from 'react'
import Button from '../ui/Button'
import Card from '../ui/Card'
import ConfirmDialog from '../ui/ConfirmDialog'
import StatusAlert from '../ui/StatusAlert'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { useMutationLocks } from '../../hooks/useMutationLocks'
import { apiPut, describeMutationFailure } from '../../utils/apiClient'
import { formatOperatorErrorText, isTransportError } from '../../utils/formatOperatorError.mjs'
import { PRICE_SOURCE_LABELS } from '../../constants/priceSources'

const labelOf = (source) => PRICE_SOURCE_LABELS[source] ?? source

const archiveLine = ({ from, predictions, hitRate, perpRealizedPnl }) => {
  const hit = hitRate?.['5m']
  const pnl = Number(perpRealizedPnl) || 0
  return `Previous scorecard (${labelOf(from)}): ${predictions} predictions, 5m hit ${Number.isFinite(hit) ? `${Math.round(hit)}%` : '—'}, perp ${formatUsd(pnl, { signed: true })}`
}

/**
 * Chooses UpDown's price source and reports what the choice left behind: the
 * paper-history mismatch hold, candle seeding, substituted minutes and the last archive.
 * A switch always passes through a confirm dialog because it archives the paper history.
 */
function PriceSourceControl({ status, onSwitched }) {
  const [pending, setPending] = useState(null)
  const [showSettingDetails, setShowSettingDetails] = useState(false)
  const settingDetailsId = useId()
  const { isBusy, runLocked } = useMutationLocks()
  const switching = isBusy('switch')
  const [error, setError] = useState(null)

  const { priceSource, stateSource, settingError, pauseReason, substitutesLastHour } = status ?? {}

  // The stamp changes when a switch (here or elsewhere) archives, so re-read then.
  const { data: config, setData: setConfig } = useOwnedResource('/api/updown/config', {
    key: 'updown-config',
    refreshKey: `${priceSource}|${stateSource}`,
  })
  const lastArchive = config?.lastArchive ?? null

  const confirmSwitch = useCallback(() => runLocked('switch', async () => {
    setError(null)
    try {
      const res = await apiPut('/api/updown/config', { priceSource: pending })
      if (!res?.ok) {
        setError(describeMutationFailure(res, 'Price source switch failed'))
        return
      }
      setPending(null)
      if (res.data?.summary) setConfig(previous => ({ ...previous, lastArchive: res.data.summary }))
      onSwitched?.()
    } catch (err) {
      setError(err?.message || 'Price source switch failed')
    }
  }), [pending, onSwitched, runLocked, setConfig])

  const openConfirmation = (source) => {
    setError(null)
    setPending(source)
  }
  const choose = (source) => {
    if (source !== priceSource) openConfirmation(source)
  }
  const mismatch = pauseReason === 'source-mismatch' && priceSource && stateSource
  // Shown before a switch too: the gateway seeds Crypto.com candles whichever source is selected and
  // whether or not UpDown is running. Payloads without sourcesSeeded only know the selected source.
  const seedingCandles = status?.sourcesSeeded
    ? status.sourcesSeeded.cryptocom === false
    : pauseReason === 'candles-not-seeded' && priceSource === 'cryptocom'

  return (
    <Card className="space-y-2 text-sm">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-gray-400">Price source:</span>
        {Object.entries(PRICE_SOURCE_LABELS).map(([source, label]) => (
          <Button
            key={source}
            onClick={() => choose(source)}
            disabled={switching}
            aria-pressed={source === priceSource}
            className="aria-pressed:hover:bg-blue-700"
            variant={source === priceSource ? 'primary' : 'secondary'} size="compact" touchTarget="always"
          >
            {label}
          </Button>
        ))}
      </div>

      {mismatch && (
        <StatusAlert
          tone="warning"
          variant="inline"
          className="flex-wrap"
          action={(
            <Button onClick={() => openConfirmation(priceSource)} disabled={switching} variant="caution" size="compact" touchTarget="always">
              {`Archive and switch to ${labelOf(priceSource)}`}
            </Button>
          )}
        >
          {`Paper history is on ${labelOf(stateSource)}; the setting says ${labelOf(priceSource)}`}
        </StatusAlert>
      )}
      {pauseReason === 'setting-unreadable' && (
        <StatusAlert
          tone="error"
          variant="inline"
          className="flex-wrap items-start"
          action={settingError && (
            <Button
              type="button"
              variant="quiet-muted"
              size="xs"
              touchTarget="always"
              aria-expanded={showSettingDetails}
              aria-controls={settingDetailsId}
              onClick={() => setShowSettingDetails(open => !open)}
            >
              {showSettingDetails ? 'Hide technical details' : 'Technical details'}
            </Button>
          )}
        >
          <div>UpDown price source setting can&apos;t be read</div>
          {settingError && (
            <div className="text-xs text-red-300 mt-0.5">
              {isTransportError(settingError)
                ? formatOperatorErrorText(settingError)
                : 'Check the UpDown price source setting in your configuration and choose Coinbase or Crypto.com index.'}
            </div>
          )}
          {settingError && showSettingDetails && (
            <div
              id={settingDetailsId}
              className="mt-2 rounded-sm border border-red-800/60 bg-gray-950/60 px-3 py-2 font-mono text-xs text-red-200 wrap-break-word"
            >
              {settingError}
            </div>
          )}
        </StatusAlert>
      )}
      {seedingCandles && (
        <StatusAlert tone="warning" variant="inline">
          Seeding Crypto.com candles
        </StatusAlert>
      )}
      {substitutesLastHour > 0 && (
        <div className="text-gray-400">{`${substitutesLastHour} of the last 60 minutes used BTC/USD in place of the index`}</div>
      )}

      {pending && (
        <ConfirmDialog
          title={`Switch price source to ${labelOf(pending)}`}
          description={pending === stateSource
            ? `Switching back to ${labelOf(pending)} resumes its existing paper history; nothing is archived.`
            : `Switching archives the scorecard, perp paper book and signal history, then starts them fresh on ${labelOf(pending)}. Your trades, position, contract and app quotes are kept.`}
          confirmLabel={`Switch to ${labelOf(pending)}`}
          variant="danger"
          busy={switching}
          error={error}
          onConfirm={confirmSwitch}
          onClose={() => setPending(null)}
        />
      )}

      {lastArchive && <div className="text-xs text-gray-400">{archiveLine(lastArchive)}</div>}
    </Card>
  )
}

export default memo(PriceSourceControl)
