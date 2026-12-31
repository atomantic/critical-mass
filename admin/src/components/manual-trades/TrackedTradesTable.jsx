import { Fragment, useMemo, useState } from 'react'
import LoadingState from '../ui/LoadingState'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import StatusBadge from '../ui/StatusBadge'
import ScrollableTableRegion from '../ui/ScrollableTableRegion'
import ClearableFilterInput from '../ui/ClearableFilterInput'
import ConfirmDialog from '../ui/ConfirmDialog'
import { TablePaginationNav, useTablePagination } from '../ui/TablePagination'
import { FormInput } from '../ui/FormControls'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { canContinueRecovery, canDeleteTrade, isOutstandingRecovery, isPendingBodyImport, isPendingRecoveryIntent, recoveredSize, trackedTradePnl, truncId } from './tradeRules'

const PAGE_SIZE = 10

const STATUS_TONES = {
  sell_recorded: 'info',
  buy_pending: 'draining',
  buy_cancelled: 'closed',
  buy_recorded: 'cyan',
  tp_pending: 'unreachable',
  buy_filled: 'cyan',
  completed: 'running',
  dismissed: 'muted',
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

function tradeStatusLabel(trade) {
  if (isPendingRecoveryIntent(trade)) return 'Recovery unconfirmed'
  if (isPendingBodyImport(trade)) return 'Import unfinished'
  return STATUS_LABELS[trade.status] || trade.status
}

function matchesTradeSearch(trade, query) {
  if (!query) return true
  const fields = [
    trade.id,
    trade.buyOrderId,
    trade.sellOrderId,
    trade.status,
    tradeStatusLabel(trade),
    trade.tradeType,
    typeof trade.note === 'string' ? trade.note : '',
  ]
  return fields.some(field => typeof field === 'string' && field.toLowerCase().includes(query))
}

/** The tracked manual trades; `actions` comes from useTradeActions. */
function TrackedTradesTable({ baseCurrency, quoteCurrency, trades, loaded, loading, error, onRefresh, actions, disabled = false }) {
  const {
    checking, rowNotices, recoveryForm, setRecoveryForm, editRecoveryValue, recovering, resumingImport,
    handleResumeImport, handleCheckStatus, openRecoveryForm, handleContinueRecovery,
    confirmingDelete, setConfirmingDelete, deleting, handleDelete,
  } = actions
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const [searchQuery, setSearchQuery] = useState('')
  const [page, setPage] = useState(0)

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filteredTrades = useMemo(
    () => (normalizedQuery ? trades.filter(trade => matchesTradeSearch(trade, normalizedQuery)) : trades),
    [trades, normalizedQuery],
  )
  const { pageCount, safePage, from, visibleRows } = useTablePagination(filteredTrades, PAGE_SIZE, page, setPage)

  const handleSearchChange = (value) => {
    setSearchQuery(value)
    setPage(0)
  }

  const confirmingTrade = confirmingDelete ? trades.find(trade => trade.id === confirmingDelete) : null

  return (
    <div className="bg-gray-900/40 rounded-lg p-3">
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <h3 className="text-xs font-medium text-purple-400">
          Tracked Manual Trades
        </h3>
        <div className="flex items-center gap-2 ml-auto">
          <span role="status" className="sr-only">{normalizedQuery ? (filteredTrades.length === 0 ? 'No trades match the filter' : `${filteredTrades.length} ${filteredTrades.length === 1 ? 'trade' : 'trades'} shown`) : ''}</span>
          {trades.length > 0 && (
            <ClearableFilterInput
              aria-label="Filter tracked manual trades"
              value={searchQuery}
              onChange={handleSearchChange}
              placeholder="Filter trades…"
              clearLabel="Clear manual trades filter"
              className="w-40"
            />
          )}
          <Button
            onClick={onRefresh}
            loading={loading}
            loadingLabel="..."
            variant="secondary" size="micro"
          >
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <StatusAlert tone="error" variant="inline" className="mb-2 text-xs">{error}</StatusAlert>
      )}
      {trades.length === 0 ? (
        // Before a successful read the list is unknown, not empty.
        loaded
          ? <p className="text-xs text-gray-400">No manual trades tracked yet.</p>
          : !error && <LoadingState as="p" message="Loading manual trades..." className="text-xs" />
      ) : filteredTrades.length === 0 ? (
        <p className="text-xs text-gray-400">No manual trades match &ldquo;{searchQuery.trim()}&rdquo;.</p>
      ) : (
        <>
          <ScrollableTableRegion aria-label="Tracked manual trades" className="@container">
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
                {visibleRows.map((trade) => {
                  const isBuyFirst = trade.tradeType === 'buy_first'
                  const isPaired = trade.tradeType === 'paired'
                  const anchorId = isBuyFirst ? trade.buyOrderId : trade.sellOrderId
                  const anchorSize = isBuyFirst ? trade.buySize : trade.sellSize
                  const note = typeof trade.note === 'string' ? trade.note : ''

                  const { pnl, pnlTitle } = trackedTradePnl(trade)

                  const pendingRecovery = isPendingRecoveryIntent(trade)
                  const pendingImport = isPendingBodyImport(trade)
                  const canContinue = canContinueRecovery(trade)
                  const formOpen = canContinue && recoveryForm?.tradeId === trade.id
                  const outstandingRecovery = isOutstandingRecovery(trade)
                  const rowNotice = rowNotices[trade.id]
                  const notice = pendingRecovery && !rowNotice?.error
                    ? trade.lastCheck
                    : rowNotice || (outstandingRecovery ? trade.lastCheck : null)
                  const showRecovery = trade.tradeType === 'sell_first' && (outstandingRecovery || formOpen)
                  const clientOrderId = pendingRecovery ? trade.recoveryIntent.clientOrderId : null
                  const recovered = recoveredSize(trade)

                  return (
                    <Fragment key={trade.id}>
                    <tr className="border-t border-gray-700/50 hover:bg-gray-700/30">
                      <td className="px-2 py-1">
                        <StatusBadge
                          tone={pendingImport || pendingRecovery ? 'warning' : (STATUS_TONES[trade.status] || 'muted')}
                          appearance="soft"
                          size="compact"
                          className="text-2xs"
                        >
                          {tradeStatusLabel(trade)}
                        </StatusBadge>
                      </td>
                      <td className="px-2 py-1 text-2xs text-gray-400">
                        {isPaired ? 'Pair' : isBuyFirst ? 'Buy\u2192TP' : 'Sell\u2192Buy'}
                      </td>
                      <td className="px-2 py-1 font-mono text-gray-400" title={anchorId}>{truncId(anchorId)}</td>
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
                        {/* No wrapping: the table would shrink this cell and stack the buttons. */}
                        <div className="flex items-center gap-1 whitespace-nowrap">
                          {pendingImport && (
                            <Button type="button" onClick={() => handleResumeImport(trade.id)}
                              aria-label={`${resumingImport === trade.id ? 'Resuming import' : 'Resume import'} for trade ${trade.id}`}
                              loading={resumingImport === trade.id}
                              loadingLabel="Resuming import..."
                              disabled={disabled || Boolean(resumingImport && resumingImport !== trade.id)}
                              title={resumingImport && resumingImport !== trade.id ? 'Another import is being resumed' : 'Finish creating the body for this recorded buy'}
                              variant="soft-purple" size="xs" touchTarget="always">
                              Resume import
                            </Button>
                          )}
                          {(pendingRecovery || trade.status === 'buy_pending' || trade.status === 'tp_pending') && (
                            <Button
                              onClick={() => handleCheckStatus(trade.id)}
                              aria-label={`${checking[trade.id] ? 'Checking' : 'Check Status'} for trade ${trade.id}`}
                              loading={Boolean(checking[trade.id])}
                              loadingLabel="Checking..."
                              disabled={disabled}
                              variant="soft-warning" size="micro"
                            >
                              Check Status
                            </Button>
                          )}
                          {canContinue && (
                            <>
                              <Button
                                type="button"
                                onClick={() => openRecoveryForm(trade, 'retry')}
                                aria-label={`Retry recovery for trade ${trade.id}`}
                                disabled={disabled}
                                variant="soft-purple" size="micro"
                              >
                                Retry recovery
                              </Button>
                              <Button
                                type="button"
                                onClick={() => openRecoveryForm(trade, 'link')}
                                aria-label={`Link replacement for trade ${trade.id}`}
                                disabled={disabled}
                                variant="soft-primary" size="micro"
                              >
                                Link replacement
                              </Button>
                            </>
                          )}
                          {canDeleteTrade(trade) && (
                            <Button
                              type="button"
                              onClick={() => setConfirmingDelete(trade.id)}
                              aria-label={`Delete trade ${trade.id}`}
                              disabled={disabled || deleting !== null}
                              variant="secondary"
                              size="micro"
                            >
                              Delete
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {(showRecovery || pendingImport || notice) && (
                      <tr className="bg-gray-900/30">
                        <td colSpan={9} className="px-2 pb-2 text-2xs text-gray-300">
                          {/* Sized from the scroll region (@container), so it stays in view while the table scrolls sideways, and clear of the region's faded right edge. */}
                          <div className="sticky left-0 w-[calc(100cqw-2rem)] wrap-anywhere">
                            {pendingImport && <p className="text-amber-300">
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
                            {clientOrderId && !notice?.error?.includes(clientOrderId) && (
                              <p className="text-amber-300">The exchange has yet to confirm recovery buy <span className="font-mono">{clientOrderId}</span>.</p>
                            )}
                            {!formOpen && notice?.error && <StatusAlert tone="error" variant="inline">{notice.error}</StatusAlert>}
                            {!notice?.error && notice?.message && <div role="status" className="text-gray-300">{notice.message}</div>}
                            {formOpen && (
                              // noValidate: the price input is type="number" with the default step, so the browser would block decimals before our own check runs.
                              <form
                                noValidate
                                className="mt-1 flex flex-wrap items-end gap-2"
                                onSubmit={(event) => {
                                  event.preventDefault()
                                  handleContinueRecovery()
                                }}
                              >
                                <FormInput
                                  id={`recovery-${trade.id}`}
                                  label={recoveryForm.mode === 'retry' ? `Recovery Buy Limit Price (${quoteCurrency})` : 'Replacement Buy Order ID'}
                                  type={recoveryForm.mode === 'retry' ? 'number' : 'text'}
                                  rawNumber
                                  value={recoveryForm.value}
                                  onChange={editRecoveryValue}
                                  error={notice?.error || undefined}
                                  errorRole="alert"
                                  controlClassName="font-mono"
                                />
                                <Button
                                  type="submit"
                                  loading={Boolean(recovering[trade.id])}
                                  loadingLabel="Submitting..."
                                  disabled={disabled || !recoveryForm.value.trim()}
                                  variant="soft-purple" size="xs" className="font-medium"
                                >
                                  {recoveryForm.mode === 'retry' ? 'Place Recovery Buy' : 'Link Buy'}
                                </Button>
                                <Button
                                  type="button"
                                  onClick={() => setRecoveryForm(null)}
                                  variant="secondary" size="xs"
                                >
                                  Cancel
                                </Button>
                              </form>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </ScrollableTableRegion>
          <TablePaginationNav
            caption="Tracked manual trades"
            page={safePage}
            setPage={setPage}
            pageCount={pageCount}
            from={from}
            visibleLength={visibleRows.length}
            total={filteredTrades.length}
            className="mt-2"
          />
        </>
      )}

      {confirmingTrade && (
        <ConfirmDialog
          id={`delete-manual-trade-${confirmingTrade.id}`}
          title={confirmingTrade.tradeType === 'paired' ? 'Unpair and delete manual trade?' : 'Delete tracked manual trade?'}
          description={confirmingTrade.tradeType === 'paired'
            ? 'Unpair and delete this manual trade record? Ledger fills stay.'
            : 'Delete this tracked manual trade record? Ledger fills stay.'}
          confirmLabel="Confirm delete"
          busyLabel="Deleting..."
          busy={disabled || deleting === confirmingTrade.id}
          onConfirm={() => handleDelete(confirmingTrade.id)}
          onClose={() => setConfirmingDelete(null)}
        />
      )}
    </div>
  )
}

export default TrackedTradesTable
