import { Fragment, memo, useState } from 'react'
import Button from '../ui/Button'
import RetryBanner from '../ui/RetryBanner'
import StatusAlert from '../ui/StatusAlert'
import ModalDialog from '../ui/ModalDialog'
import LoadingState from '../ui/LoadingState'
import StatusBadge from '../ui/StatusBadge'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { formatAsset, formatQuote, formatQuotePrice } from '../../utils/format.mjs'
import { formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { plural } from '../../utils/plural.mjs'

const PRESETS = [
  { key: 'value', label: 'Half the value', hint: 'Cheaper buys holding about half the cost' },
  { key: 'count', label: 'Half the buys', hint: 'The cheaper half of the buys' },
  { key: 'price', label: 'Below avg cost', hint: 'Buys priced below the average cost' },
]

function HalfSummary({ title, half, quoteCurrency, asset, accent }) {
  if (!half) return null
  const tp = half.tp || {}
  return (
    <div className={`flex-1 rounded-sm border p-2 text-xs ${accent ? 'border-cyan-700/60 bg-cyan-950/30' : 'border-gray-600 bg-gray-800/60'}`}>
      <div className={`font-medium mb-1 ${accent ? 'text-cyan-300' : 'text-gray-200'}`}>{title}</div>
      <div className="text-gray-400">{plural(half.buyCount, 'buy')} · {formatAsset(half.assetQty)} {asset}</div>
      <div className="text-gray-400">Cost {formatQuote(half.costBasis, quoteCurrency)} · avg {formatQuotePrice(half.avgPrice, quoteCurrency)}</div>
      <div className="mt-1 font-mono text-gray-100">
        {tp.skip ? <span className="text-red-300">No TP</span> : <>Sell at {formatQuotePrice(tp.tpPrice, quoteCurrency)} <span className="text-gray-400">(+{tp.tpPct?.toFixed(2)}%)</span></>}
      </div>
    </div>
  )
}

/**
 * Split one TP into two. The engine lists the TP's buys cheapest first and
 * plans every split point; the operator picks where the line falls (a preset
 * or the slider), and the cheaper buys move to a new TP. Both TPs open at
 * their automatic targets, held as manual targets so the operator can edit
 * either afterwards. `split` is { bodyId, bodyLabel } while open, else null.
 */
function TpSplitDialog({ split, exchange, pairQuery, busy, error = '', onClose, onConfirm, quoteCurrency = 'USD', asset = '' }) {
  if (!split) return null
  return (
    <ModalDialog onClose={onClose} dismissible={!busy} labelledBy="tp-split-title" describedBy="tp-split-description" maxWidthClassName="max-w-lg">
      <TpSplitBody split={split} exchange={exchange} pairQuery={pairQuery} busy={busy} error={error} onClose={onClose} onConfirm={onConfirm} quoteCurrency={quoteCurrency} asset={asset} />
    </ModalDialog>
  )
}

export default memo(TpSplitDialog)

function TpSplitBody({ split, exchange, pairQuery, busy, error, onClose, onConfirm, quoteCurrency, asset }) {
  const url = `/api/${exchange}/regime/split-body-preview${pairQuery}&bodyId=${encodeURIComponent(split.bodyId)}`
  const { data, error: loadError, loading, reload } = useOwnedResource(url, { errorMessage: 'Could not load the split preview.' })
  const [pickedCut, setPickedCut] = useState(null)

  const units = data?.units ?? []
  const cuts = data?.cuts ?? []
  const cut = pickedCut ?? data?.suggestions?.value ?? 1
  const plan = cuts.find(c => c.cut === cut)
  const planError = plan?.error ? formatOperatorErrorText(plan.error, { exchange }) : ''
  const formattedError = error ? formatOperatorErrorText(error, { exchange }) : ''
  const canSplit = Boolean(plan && !plan.error)

  return (
    <>
      <h3 id="tp-split-title" className="text-white text-lg font-medium mb-1">Split TP</h3>
      <p id="tp-split-description" className="text-gray-400 text-xs mb-3">
        Move the cheaper buys of body <span className="font-mono">…{split.bodyLabel}</span> to their own TP. Pick where the line falls.
      </p>

      {loading && !data && <LoadingState message="Planning split…" className="text-sm text-center py-4" />}
      {loadError && !data && (
        <RetryBanner
          variant="inline"
          className="justify-between mb-3 text-sm"
          message={loadError}
          onRetry={reload}
          retrying={loading}
          disabled={busy}
          size="xs"
        />
      )}

      {data && (
        <>
          <div className="flex gap-1 mb-3" role="group" aria-label="Split presets">
            {PRESETS.map(p => {
              const presetCut = data.suggestions?.[p.key]
              return (
                <Button
                  key={p.key}
                  variant={presetCut === cut ? 'accent' : 'secondary'} size="compact-xs" className="flex-1"
                  title={p.hint}
                  aria-pressed={presetCut === cut}
                  onClick={() => setPickedCut(presetCut)}
                  disabled={busy}
                >
                  {p.label}
                </Button>
              )
            })}
          </div>

          <label htmlFor="tp-split-cut" className="text-gray-400 text-xs block mb-1">
            Cheapest {plural(cut, 'buy')} of {units.length} move to the new TP
          </label>
          <input
            id="tp-split-cut"
            type="range"
            min={1}
            max={units.length - 1}
            step={1}
            value={cut}
            onChange={(e) => setPickedCut(Number(e.target.value))}
            disabled={busy}
            className="w-full accent-cyan-500 mb-2"
            data-dialog-initial-focus
          />

          <ScrollableTableRegion overflow="y" aria-label="Buys in split preview" className="max-h-40 border border-gray-700 mb-3">
            <table className="w-full text-xs font-mono">
              <caption className="sr-only">Buys in split preview</caption>
              <thead className="sticky top-0 bg-gray-900 text-gray-400 font-sans">
                <tr className="border-b border-gray-700">
                  <th scope="col" className="px-2 py-1 text-left font-medium">Price</th>
                  <th scope="col" className="px-2 py-1 text-right font-medium">{asset ? `Size (${asset})` : 'Size'}</th>
                  <th scope="col" className="px-2 py-1 text-right font-medium">Cost</th>
                  <th scope="col" className="px-2 py-1 text-right font-medium">Target</th>
                </tr>
              </thead>
              <tbody>
                {units.map((u, i) => {
                  const movesToNewTp = i < cut
                  return (
                    <Fragment key={u.orderId}>
                      <tr className={movesToNewTp ? 'bg-cyan-950/40 text-cyan-200' : 'text-gray-300'}>
                        <td className="px-2 py-0.5">{formatQuotePrice(u.price, quoteCurrency)}</td>
                        <td className="px-2 py-0.5 text-right">{formatAsset(u.assetQty)}</td>
                        <td className="px-2 py-0.5 text-right text-gray-400">{formatQuote(u.costBasis, quoteCurrency)}</td>
                        <td className="px-2 py-0.5 text-right font-sans">
                          <StatusBadge tone={movesToNewTp ? 'info' : 'muted'} appearance="soft" size="compact">
                            {movesToNewTp ? 'New TP' : 'Kept'}
                          </StatusBadge>
                        </td>
                      </tr>
                      {i === cut - 1 && cut < units.length && (
                        <tr className="bg-gray-900/90 border-y-2 border-cyan-500">
                          <td colSpan={4} className="px-2 py-0.5 text-center text-2xs font-sans font-semibold uppercase tracking-wide text-cyan-300">
                            Split line — above moves to New TP · below stays Kept
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </ScrollableTableRegion>

          <div className="flex flex-col sm:flex-row gap-2">
            <HalfSummary title="New TP (cheaper buys)" half={plan?.moved} quoteCurrency={quoteCurrency} asset={asset} accent />
            <HalfSummary title="Kept TP (pricier buys)" half={plan?.kept} quoteCurrency={quoteCurrency} asset={asset} />
          </div>
          <p role="status" className={planError ? 'text-yellow-300 text-xs mt-2' : 'sr-only'}>{planError && `${planError} — move the line.`}</p>
          <p className="text-gray-400 text-xs mt-2">
            Both TPs start at these automatic targets and stay there until you change them with the Edit button.
          </p>
        </>
      )}

      {formattedError && <StatusAlert tone="error" variant="inline" className="mt-3 text-sm">{formattedError}</StatusAlert>}
      <div className="flex justify-end gap-3 mt-4">
        <Button variant="cancel" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="accent" loading={busy} loadingLabel="Splitting..." disabled={!canSplit} onClick={() => onConfirm(units.slice(0, cut).map(u => u.orderId))}>
          Split TP
        </Button>
      </div>
    </>
  )
}
