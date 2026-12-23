import Button from '../ui/Button'
import { CHECKBOX_TARGET } from '../ui/touchTarget'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import { FormInput } from '../ui/FormControls'
import PairMatch from './PairMatch'
import { truncId } from './tradeRules'

/** Import one unaccounted order as an orphan or as a pair; `panel` comes from useImportPanel. */
function ImportPanel({ panel, baseCurrency, quoteCurrency }) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const { draft, importError, matchSuggestions, buttonState, close, updateDraft, toggleMatch, editRecoveryPrice, submit } = panel
  const { order, importTab, selectedMatch, remainderAsReserves, importMode, recoveryBuyPrice, existingBuyOrderId, createBody, importNote } = draft

  return (
    <div className="bg-gray-900/60 rounded-lg p-4 border border-purple-500/30">
      <h4 className="text-xs font-medium text-purple-400 mb-3">
        Import {order.side.toUpperCase()}: {truncId(order.orderId)}
      </h4>

      {/* Order summary */}
      <div className="grid grid-cols-3 gap-3 mb-3 text-xs">
        <div>
          <span className="text-gray-400">Size:</span>
          <span className="ml-1 text-gray-300">{formatAsset(order.totalBtc)} {baseCurrency}</span>
        </div>
        <div>
          <span className="text-gray-400">Price:</span>
          <span className="ml-1 text-gray-300">{formatPrice(order.avgPrice)}</span>
        </div>
        <div>
          <span className="text-gray-400">Total:</span>
          <span className="ml-1 text-gray-300">{formatMoney(order.totalUsdc)}</span>
        </div>
      </div>

      {/* Tab selector */}
      <div className="flex gap-2 mb-3">
        <Button
          onClick={() => updateDraft({ importTab: 'orphan', selectedMatch: null })}
          variant={importTab === 'orphan' ? 'soft-purple' : 'secondary'} size="xs"
        >
          Import as Orphan
        </Button>
        <Button
          onClick={() => updateDraft({ importTab: 'pair' })}
          variant={importTab === 'pair' ? 'soft-purple' : 'secondary'} size="xs"
        >
          Pair with Match
          {matchSuggestions.length > 0 && (
            <span className="ml-1 text-2xs opacity-60">({matchSuggestions.length})</span>
          )}
        </Button>
      </div>

      {/* Orphan tab */}
      {importTab === 'orphan' && (
        <div>
          {order.side === 'sell' ? (
            <>
              {/* Existing sell orphan flow */}
              <div className="flex gap-2 mb-3">
                <Button
                  onClick={() => updateDraft({ importMode: 'record' })}
                  variant={importMode === 'record' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Record Only
                </Button>
                <Button
                  onClick={() => updateDraft({ importMode: 'place' })}
                  variant={importMode === 'place' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Place Recovery Buy
                </Button>
                <Button
                  onClick={() => updateDraft({ importMode: 'link' })}
                  variant={importMode === 'link' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Link Existing Buy
                </Button>
              </div>

              {importMode === 'record' ? (
                <div className="text-2xs text-gray-400 mb-3">
                  Records the sell without placing or linking a buy. You can add a recovery buy later from the tracked trade.
                </div>
              ) : importMode === 'place' ? (
                <div className="mb-3">
                  <FormInput
                    id="recovery-buy-price"
                    label={`Recovery Buy Limit Price (${quoteCurrency})`}
                    type="number"
                    rawNumber
                    value={recoveryBuyPrice}
                    onChange={editRecoveryPrice}
                    aria-invalid={Boolean(importError)}
                    aria-describedby={importError ? 'manual-trade-import-error' : undefined}
                    placeholder={`Price per ${baseCurrency}`}
                  />
                  <div className="text-2xs text-gray-400 mt-0.5">
                    Will place a good-till-cancelled limit buy for {formatAsset(order.totalBtc)} {baseCurrency}
                  </div>
                </div>
              ) : (
                <FormInput
                  id="existing-buy-order-id"
                  className="mb-3"
                  label="Existing Buy Order ID"
                  value={existingBuyOrderId}
                  onChange={(value) => updateDraft({ existingBuyOrderId: value })}
                  placeholder="e.g. abc123-def456-..."
                  controlClassName="font-mono"
                />
              )}
            </>
          ) : (
            /* Buy orphan flow */
            <div className="mb-3">
              <label className="flex items-center gap-2 min-h-11 md:pointer-fine:min-h-6 text-xs text-gray-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={createBody}
                  onChange={(e) => updateDraft({ createBody: e.target.checked })}
                  className={`${CHECKBOX_TARGET} rounded-sm border-gray-600 bg-gray-700`}
                />
                Create celestial body for TP management
              </label>
              <div className="text-2xs text-gray-400 mt-1 ml-5">
                {createBody
                  ? 'Engine will create a satellite body and place a take-profit sell order'
                  : 'Buy fills will be ingested into the ledger without TP management'}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Pair tab */}
      {importTab === 'pair' && (
        <PairMatch
          order={order}
          suggestions={matchSuggestions}
          selectedMatch={selectedMatch}
          onToggle={toggleMatch}
          remainderAsReserves={remainderAsReserves}
          onRemainderAsReservesChange={(value) => updateDraft({ remainderAsReserves: value })}
          baseCurrency={baseCurrency}
          quoteCurrency={quoteCurrency}
        />
      )}

      {/* Note field */}
      <FormInput
        id="import-note"
        className="mb-3"
        label="Note (optional)"
        maxLength={500}
        value={importNote}
        onChange={(value) => updateDraft({ importNote: value })}
        placeholder="e.g. Manual rebalancing"
      />

      {/* Action buttons */}
      {importError && importTab === 'orphan' && importMode === 'place' && (
        <p id="manual-trade-import-error" role="alert" className="mb-2 text-xs text-red-400">{importError}</p>
      )}
      <div className="flex gap-2">
        <Button
          onClick={submit}
          disabled={buttonState.disabled}
          variant="soft-purple" size="xs" className="font-medium"
        >
          {buttonState.label}
        </Button>
        <Button
          onClick={close}
          variant="secondary" size="xs"
        >
          Cancel
        </Button>
      </div>
    </div>
  )
}

export default ImportPanel
