import { Fragment } from 'react'
import LoadingState from '../ui/LoadingState'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import { FormInput } from '../ui/FormControls'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { canContinueRecovery, canDeleteTrade, isOutstandingRecovery, isPendingBodyImport, recoveredSize, trackedTradePnl, truncId } from './tradeRules'

const STATUS_COLORS = {
  sell_recorded: 'bg-blue-600/30 text-blue-400 border-blue-500/30',
  // eslint-disable-next-line no-restricted-syntax -- translucent status pill with its own -400 text token
  buy_pending: 'bg-yellow-600/30 text-yellow-400 border-yellow-500/30',
  buy_cancelled: 'bg-red-900/40 text-red-300 border-red-500/40',
  buy_recorded: 'bg-cyan-600/30 text-cyan-400 border-cyan-500/30',
  tp_pending: 'bg-orange-600/30 text-orange-400 border-orange-500/30',
  // eslint-disable-next-line no-restricted-syntax -- translucent status pill with its own -400 text token
  completed: 'bg-green-600/30 text-green-400 border-green-500/30',
  dismissed: 'bg-gray-600/30 text-gray-400 border-gray-500/30',
}

const STATUS_LABELS = {
  sell_recorded: 'Sell Recorded',
  buy_pending: 'Buy Pending',
  buy_cancelled: 'Recovery Cancelled',
  buy_recorded: 'Buy Recorded',
  tp_pending: 'TP Pending',
  buy_filled: 'Buy Filled',
  completed: 'Completed',
  dismissed: 'Dismissed',
}

/** The tracked manual trades; `actions` comes from useTradeActions. */
function TrackedTradesTable({ baseCurrency, quoteCurrency, trades, loaded, loading, error, onRefresh, actions }) {
  const {
    checking, rowNotices, recoveryForm, setRecoveryForm, recovering, resumingImport,
    handleResumeImport, handleCheckStatus, openRecoveryForm, handleContinueRecovery,
    confirmingDelete, setConfirmingDelete, deleting, handleDelete,
  } = actions
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)

  return (
    <div className="bg-gray-900/40 rounded-lg p-3">
      <h3 className="text-xs font-medium text-purple-400 mb-2 flex items-center gap-2">
        Tracked Manual Trades
        <Button
          onClick={onRefresh}
          disabled={loading}
          variant="secondary" size="micro" className="ml-auto"
        >
          {loading ? '...' : 'Refresh'}
        </Button>
      </h3>

      {error && (
        <StatusAlert tone="error" variant="inline" className="mb-2 text-xs">{error}</StatusAlert>
      )}
      {trades.length === 0 ? (
        // Before a successful read the list is unknown, not empty.
        loaded
          ? <p className="text-xs text-gray-400">No manual trades tracked yet.</p>
          : !error && <LoadingState as="p" message="Loading manual trades..." className="text-xs" />
      ) : (
        <ScrollableTableRegion aria-label="Tracked manual trades">
          <table className="w-full text-xs">
            <caption className="sr-only">Tracked manual trades</caption>
            <thead>
              <tr className="text-gray-400 text-left">
                <th scope="col" className="px-2 py-1">Status</th>
                <th scope="col" className="px-2 py-1">Type</th>
                <th scope="col" className="px-2 py-1">Anchor</th>
                <th scope="col" className="px-2 py-1 text-right">Size ({baseCurrency})</th>
                <th scope="col" className="px-2 py-1 text-right">Buy Price</th>
                <th scope="col" className="px-2 py-1 text-right">Sell Price</th>
                <th scope="col" className="px-2 py-1 text-right">P&L</th>
                <th scope="col" className="px-2 py-1">Note</th>
                <th scope="col" className="px-2 py-1">Actions</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((trade) => {
                const isBuyFirst = trade.tradeType === 'buy_first'
                const isPaired = trade.tradeType === 'paired'
                const anchorId = isBuyFirst ? trade.buyOrderId : trade.sellOrderId
                const anchorSize = isBuyFirst ? trade.buySize : trade.sellSize
                const note = typeof trade.note === 'string' ? trade.note : ''

                const { pnl, pnlTitle } = trackedTradePnl(trade)

                const notice = rowNotices[trade.id] || (isOutstandingRecovery(trade) ? trade.lastCheck : null)
                const formOpen = recoveryForm?.tradeId === trade.id
                const showRecovery = trade.tradeType === 'sell_first' && (isOutstandingRecovery(trade) || formOpen)
                const pendingImport = isPendingBodyImport(trade)
                const recovered = recoveredSize(trade)

                return (
                  <Fragment key={trade.id}>
                  <tr className="border-t border-gray-700/50 hover:bg-gray-700/30">
                    <td className="px-2 py-1">
                      <span className={`px-1.5 py-0.5 rounded-sm text-2xs border ${STATUS_COLORS[trade.status] || STATUS_COLORS.dismissed}`}>
                        {pendingImport ? 'Import unfinished' : STATUS_LABELS[trade.status] || trade.status}
                      </span>
                    </td>
                    <td className="px-2 py-1 text-2xs text-gray-400">
                      {isPaired ? 'Pair' : isBuyFirst ? 'Buy\u2192TP' : 'Sell\u2192Buy'}
                    </td>
                    <td className="px-2 py-1 font-mono text-gray-400">{truncId(anchorId)}</td>
                    <td className="px-2 py-1 text-right text-gray-300">{formatAsset(anchorSize)}</td>
                    <td className="px-2 py-1 text-right text-green-400">
                      {trade.buyPrice ? formatPrice(trade.buyPrice) : '-'}
                    </td>
                    <td className="px-2 py-1 text-right text-red-400">
                      {trade.sellPrice ? formatPrice(trade.sellPrice) : '-'}
                    </td>
                    <td className={`px-2 py-1 text-right font-medium ${pnl === null ? 'text-gray-400' : pnlColorClass(pnl)}`} title={pnlTitle}>
                      {pnl !== null ? formatMoney(pnl, { signed: true }) : trade.realizedPnlUnavailable ? 'n/a' : '-'}
                    </td>
                    <td className="px-2 py-1 text-gray-400 max-w-[120px] truncate" title={note}>
                      {note || '-'}
                    </td>
                    <td className="px-2 py-1">
                      {pendingImport && (
                        <Button type="button" onClick={() => handleResumeImport(trade.id)}
                          disabled={Boolean(resumingImport)}
                          title={resumingImport && resumingImport !== trade.id ? 'Another import is being resumed' : 'Finish creating the body for this recorded buy'}
                          variant="soft-purple" size="xs" touchTarget="always">
                          {resumingImport === trade.id ? 'Resuming import...' : 'Resume import'}
                        </Button>
                      )}
                      {(trade.status === 'buy_pending' || trade.status === 'tp_pending') && (
                        <Button
                          onClick={() => handleCheckStatus(trade.id)}
                          disabled={checking[trade.id]}
                          variant="soft-warning" size="micro"
                        >
                          {checking[trade.id] ? 'Checking...' : 'Check Status'}
                        </Button>
                      )}
                      {canContinueRecovery(trade) && (
                        <span className="flex gap-1">
                          <Button
                            type="button"
                            onClick={() => openRecoveryForm(trade, 'retry')}
                            variant="soft-purple" size="micro"
                          >
                            Retry recovery
                          </Button>
                          <Button
                            type="button"
                            onClick={() => openRecoveryForm(trade, 'link')}
                            variant="soft-primary" size="micro"
                          >
                            Link replacement
                          </Button>
                        </span>
                      )}
                      {canDeleteTrade(trade) && (confirmingDelete === trade.id ? (
                        <span className="flex flex-wrap items-center gap-1 mt-1">
                          <span className="text-2xs text-gray-300">
                            {trade.tradeType === 'paired' ? 'Unpair and delete? Ledger fills stay.' : 'Delete this record? Ledger fills stay.'}
                          </span>
                          <Button type="button" onClick={() => handleDelete(trade.id)} disabled={deleting !== null} variant="soft-warning" size="micro">
                            {deleting === trade.id ? 'Deleting...' : 'Confirm delete'}
                          </Button>
                          <Button type="button" onClick={() => setConfirmingDelete(null)} variant="secondary" size="micro">
                            Keep
                          </Button>
                        </span>
                      ) : (
                        <Button type="button" onClick={() => setConfirmingDelete(trade.id)} variant="secondary" size="micro" className="ml-1">
                          Delete
                        </Button>
                      ))}
                    </td>
                  </tr>
                  {(showRecovery || pendingImport || notice) && (
                    <tr className="bg-gray-900/30">
                      <td colSpan={9} className="px-2 pb-2 text-2xs text-gray-300">
                        {pendingImport && <p className="text-amber-300 break-all">
                          This buy was recorded, but its body import did not finish. Resume the existing import to finish linking or creating the body; this may place its take-profit sell.
                          {' '}Buy {trade.buyOrderId} &middot; body {trade.bodyIntent.bodyId}
                        </p>}
                        {showRecovery && (
                          <div>
                            Recovered {formatAsset(recovered)} of {formatAsset(trade.sellSize || 0)}
                            {trade.buyOrderId && <> &middot; buy <span className="font-mono">{truncId(trade.buyOrderId)}</span></>}
                            {(trade.recoveryAttempts?.length || 0) > 1 && <> &middot; {trade.recoveryAttempts.length} attempts</>}
                          </div>
                        )}
                        {!formOpen && notice?.error && <StatusAlert tone="error" variant="inline">{notice.error}</StatusAlert>}
                        {!notice?.error && notice?.message && <div role="status" className="text-gray-300">{notice.message}</div>}
                        {formOpen && (
                          <div className="mt-1 flex flex-wrap items-end gap-2">
                            <FormInput
                              id={`recovery-${trade.id}`}
                              label={recoveryForm.mode === 'retry' ? `Recovery Buy Limit Price (${quoteCurrency})` : 'Replacement Buy Order ID'}
                              type={recoveryForm.mode === 'retry' ? 'number' : 'text'}
                              rawNumber
                              value={recoveryForm.value}
                              onChange={(value) => setRecoveryForm(prev => ({ ...prev, value }))}
                              error={notice?.error || undefined}
                              errorRole="alert"
                              controlClassName="font-mono"
                            />
                            <Button
                              type="button"
                              onClick={handleContinueRecovery}
                              disabled={recovering[trade.id] || !recoveryForm.value.trim()}
                              variant="soft-purple" size="xs" className="font-medium"
                            >
                              {recovering[trade.id] ? 'Submitting...' : recoveryForm.mode === 'retry' ? 'Place Recovery Buy' : 'Link Buy'}
                            </Button>
                            <Button
                              type="button"
                              onClick={() => setRecoveryForm(null)}
                              variant="secondary" size="xs"
                            >
                              Cancel
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </ScrollableTableRegion>
      )}
    </div>
  )
}

export default TrackedTradesTable
