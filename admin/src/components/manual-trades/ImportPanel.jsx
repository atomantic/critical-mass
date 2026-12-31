import { useEffect, useRef } from 'react'
import Button from '../ui/Button'
import SegmentedControl from '../ui/SegmentedControl'
import StatusAlert from '../ui/StatusAlert'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import { FormCheckbox, FormInput } from '../ui/FormControls'
import PairMatch from './PairMatch'
import { truncId } from './tradeRules'

/** Import one unaccounted order as an orphan or as a pair; `panel` comes from useImportPanel. */
function ImportPanel({ panel, onCancel, baseCurrency, quoteCurrency }) {
  const { formatMoney, formatPrice } = quoteFormatters(quoteCurrency)
  const { draft, importing, importError, matchSuggestions, buttonState, updateDraft, toggleMatch, editRecoveryPrice, submit } = panel
  const { order, importTab, selectedMatch, remainderAsReserves, importMode, recoveryBuyPrice, existingBuyOrderId, createBody, importNote } = draft
  const panelRef = useRef(null)

  // Bring the panel into view when it opens and when another order is opened.
  useEffect(() => {
    panelRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [order.orderId])

  const handleSubmit = (event) => {
    event.preventDefault()
    if (buttonState.disabled) return
    submit()
  }

  // noValidate: the recovery price is a number input, and native step checks
  // would block decimal prices before the panel's own message can show.
  return (
    <form
      ref={panelRef}
      onSubmit={handleSubmit}
      noValidate
      data-import-order-form={order.orderId}
      className="bg-gray-900/60 rounded-lg p-4 border border-purple-500/30"
    >
      <h3 tabIndex={-1} className="text-xs font-medium text-purple-400 mb-3" title={order.orderId}>
        Import {order.side.toUpperCase()}: {truncId(order.orderId)}
      </h3>

      {/* Order summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3 mb-3 text-xs">
        <div className="min-w-0">
          <div className="text-gray-400">Size:</div>
          <div className="mt-0.5 wrap-break-word text-gray-300">{formatAsset(order.totalBtc)} {baseCurrency}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Price:</div>
          <div className="mt-0.5 wrap-break-word text-gray-300">{formatPrice(order.avgPrice)}</div>
        </div>
        <div className="min-w-0">
          <div className="text-gray-400">Total:</div>
          <div className="mt-0.5 wrap-break-word text-gray-300">{formatMoney(order.totalUsdc)}</div>
        </div>
      </div>

      {/* Tab selector */}
      <SegmentedControl
        label="Import type"
        className="flex gap-2 mb-3"
        value={importTab}
        onChange={(nextTab) => updateDraft(nextTab === 'orphan' ? { importTab: 'orphan', selectedMatch: null } : { importTab: nextTab })}
        options={[
          { value: 'orphan', label: 'Import as Orphan' },
          {
            value: 'pair',
            label: (
              <>
                Pair with Match
                {matchSuggestions.length > 0 && (
                  <span className="ml-1 text-2xs opacity-60">({matchSuggestions.length})</span>
                )}
              </>
            ),
          },
        ]}
        activeVariant="soft-purple"
        inactiveVariant="secondary"
        size="xs"
      />

      {/* Orphan tab */}
      {importTab === 'orphan' && (
        <div>
          {order.side === 'sell' ? (
            <>
              {/* Existing sell orphan flow */}
              <SegmentedControl
                label="Sell orphan import mode"
                className="flex gap-2 mb-3"
                value={importMode}
                onChange={(nextMode) => updateDraft({ importMode: nextMode })}
                options={[
                  { value: 'record', label: 'Record Only' },
                  { value: 'place', label: 'Place Recovery Buy' },
                  { value: 'link', label: 'Link Existing Buy' },
                ]}
                activeVariant="soft-purple"
                inactiveVariant="secondary"
                size="xs"
              />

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
            <FormCheckbox
              className="mb-3"
              label="Create celestial body for TP management"
              labelClassName="text-xs"
              hint={createBody
                ? 'Engine will create a satellite body and place a take-profit sell order'
                : 'Buy fills will be ingested into the ledger without TP management'}
              checked={createBody}
              onChange={(checked) => updateDraft({ createBody: checked })}
            />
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
        <StatusAlert id="manual-trade-import-error" tone="error" variant="inline" className="mb-2 text-xs">{importError}</StatusAlert>
      )}
      <div className="flex gap-2">
        <Button
          type="submit"
          // A pending submit keeps focus; handleSubmit still ignores it.
          disabled={buttonState.disabled && !importing}
          loading={importing}
          loadingLabel={buttonState.label}
          variant="soft-purple" size="xs" className="font-medium"
        >
          {buttonState.label}
        </Button>
        <Button
          type="button"
          onClick={onCancel}
          variant="secondary" size="xs"
        >
          Cancel
        </Button>
      </div>
    </form>
  )
}

export default ImportPanel
