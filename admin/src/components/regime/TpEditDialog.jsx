import { memo } from 'react'
import { FormCheckbox, inputClassName } from '../ui/FormControls'
import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import ModalDialog from '../ui/ModalDialog'
import { formatQuotePrice, isUsdQuote } from '../../utils/format.mjs'

// Set-TP-target editor for one celestial body (by % above average cost, or by
// limit price). Bespoke rather than a ConfirmDialog: initial focus belongs on
// the active mode's input, not on Cancel, and Confirm's label and enabled state
// depend on the mode. `tp` is the editor state owned by useRegimeDashboardActions
// (null while closed); `setTp` is its setter, so the dialog needs no per-field
// callbacks. The initial-focus marker is used when the dialog opens. React's
// autoFocus handles inputs mounted by a mode switch while it is open.
function TpEditDialog({ tp, setTp, busy, error = '', onSubmit, onClearManual, priceDecimals = 2, quoteCurrency = 'USD' }) {
  if (!tp) return null
  const close = () => setTp(null)
  const pctVal = parseFloat(tp.inputValue)
  const pctInvalid = !tp.inputValue || !Number.isFinite(pctVal) || pctVal <= 0
  const pctDisabled = busy || pctInvalid
  const pctError = pctInvalid ? 'Enter a percentage greater than 0.' : ''

  const minPrice = tp.avgPrice || 0
  const priceVal = parseFloat(tp.priceValue)
  const priceInvalid = !tp.priceValue || !Number.isFinite(priceVal) || priceVal <= minPrice
  const priceDisabled = busy || priceInvalid
  const priceError = priceInvalid
    ? (tp.avgPrice
      ? `Enter a price above average cost (${formatQuotePrice(tp.avgPrice, quoteCurrency)}).`
      : 'Enter a price greater than 0.')
    : ''

  return (
    <ModalDialog
      onClose={close}
      dismissible={!busy}
      labelledBy="tp-edit-title"
      describedBy="tp-edit-description"
      maxWidthClassName="max-w-sm"
    >
      <h3 id="tp-edit-title" className="text-white text-lg font-medium mb-1">Set TP Target</h3>
      <p id="tp-edit-description" className="text-gray-400 text-xs font-mono mb-3">body …{tp.bodyLabel}</p>
      {/* Mode tabs */}
      <div role="group" aria-label="Take-profit target mode" className="flex mb-3 border border-gray-600 rounded-sm overflow-hidden">
        <Button
          aria-pressed={tp.mode === 'pct'}
          variant={tp.mode === 'pct' ? 'accent' : 'secondary'} size="compact-xs" className="flex-1 font-medium"
          onClick={() => setTp(prev => ({ ...prev, mode: 'pct' }))}
          disabled={busy}
        >
          Percentage
        </Button>
        <Button
          aria-pressed={tp.mode === 'price'}
          variant={tp.mode === 'price' ? 'accent' : 'secondary'} size="compact-xs" className="flex-1 font-medium"
          onClick={() => setTp(prev => ({ ...prev, mode: 'price' }))}
          disabled={busy}
        >
          Limit Price
        </Button>
      </div>
      {tp.mode === 'pct' ? (
        <div className="mb-1">
          <label htmlFor="tp-edit-pct-input" className="text-gray-400 text-xs block mb-1">Take-profit % above avg cost</label>
          <div className="flex items-center gap-2">
            <input
              id="tp-edit-pct-input"
              type="number"
              step="any"
              min="0"
              disabled={busy}
              aria-invalid={pctInvalid || undefined}
              aria-describedby={pctInvalid ? 'tp-edit-pct-error' : undefined}
              className={`${inputClassName('standard')} flex-1 font-mono disabled:opacity-50 disabled:cursor-not-allowed`}
              value={tp.inputValue}
              onChange={(e) => {
                const value = e.target.value
                const pct = parseFloat(value)
                const newPrice = tp.avgPrice && !Number.isNaN(pct) && pct > 0
                  ? (tp.avgPrice * (1 + pct / 100)).toFixed(priceDecimals)
                  : tp.priceValue
                setTp(prev => ({ ...prev, inputValue: value, priceValue: newPrice }))
              }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !pctDisabled) onSubmit('pct') }}
              data-dialog-initial-focus
              autoFocus
            />
            <span className="text-gray-400 text-sm">%</span>
          </div>
          {pctError && (
            <p id="tp-edit-pct-error" className="text-red-400 text-xs mt-1">{pctError}</p>
          )}
          {tp.currentTpPct && (
            <p className="text-gray-400 text-xs mt-1">Current: {tp.currentTpPct}%</p>
          )}
          {tp.avgPrice && tp.inputValue && !Number.isNaN(pctVal) && !pctInvalid && (
            <p className="text-gray-400 text-xs mt-0.5">= {formatQuotePrice(Number((tp.avgPrice * (1 + pctVal / 100)).toFixed(priceDecimals)), quoteCurrency)}</p>
          )}
        </div>
      ) : (
        <div className="mb-1">
          <label htmlFor="tp-edit-price-input" className="text-gray-400 text-xs block mb-1">Limit sell price ({quoteCurrency})</label>
          <div className="flex items-center gap-2">
            <span className="text-gray-400 text-sm">{isUsdQuote(quoteCurrency) ? '$' : quoteCurrency}</span>
            <input
              id="tp-edit-price-input"
              type="number"
              step="any"
              min="0"
              disabled={busy}
              aria-invalid={priceInvalid || undefined}
              aria-describedby={priceInvalid ? 'tp-edit-price-error' : undefined}
              className={`${inputClassName('standard')} flex-1 font-mono disabled:opacity-50 disabled:cursor-not-allowed`}
              value={tp.priceValue}
              onChange={(e) => {
                const value = e.target.value
                const price = parseFloat(value)
                const newPct = tp.avgPrice && !Number.isNaN(price) && price > tp.avgPrice
                  ? (((price - tp.avgPrice) / tp.avgPrice) * 100).toFixed(2)
                  : tp.inputValue
                setTp(prev => ({ ...prev, priceValue: value, inputValue: newPct }))
              }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !priceDisabled) onSubmit('price') }}
              data-dialog-initial-focus
              autoFocus
            />
          </div>
          {priceError && (
            <p id="tp-edit-price-error" className="text-red-400 text-xs mt-1">{priceError}</p>
          )}
          {tp.currentPrice && (
            <p className="text-gray-400 text-xs mt-1">Current: {formatQuotePrice(tp.currentPrice, quoteCurrency)}</p>
          )}
          {tp.avgPrice && tp.priceValue && !Number.isNaN(priceVal) && priceVal > tp.avgPrice && (
            <p className="text-gray-400 text-xs mt-0.5">= {(((priceVal - tp.avgPrice) / tp.avgPrice) * 100).toFixed(2)}% above avg cost</p>
          )}
          {tp.avgPrice && (
            <p className="text-gray-400 text-xs mt-0.5">Avg cost: {formatQuotePrice(tp.avgPrice, quoteCurrency)}</p>
          )}
        </div>
      )}
      <FormCheckbox
        className="mt-3"
        label="Sell now if the market is already above this price"
        labelClassName="text-xs"
        hint="Off: the sell rests just above the market and pays the maker fee. On: it sells immediately and pays the taker fee."
        checked={tp.sellNow === true}
        disabled={busy}
        onChange={(checked) => setTp(prev => ({ ...prev, sellNow: checked }))}
      />
      {tp.targetMode === 'manual' && (
        <div className="mt-3">
          <Button variant="secondary" size="compact-xs" onClick={onClearManual} disabled={busy}>
            Use automatic target
          </Button>
          <p className="text-gray-400 text-xs mt-1">Hands this sell back to the engine.</p>
        </div>
      )}
      {error && <StatusAlert tone="error" variant="inline" className="mt-3 text-sm">{error}</StatusAlert>}
      <div className="flex justify-end gap-3 mt-4">
        <Button variant="cancel"
          onClick={close}
          disabled={busy}
        >
          Cancel
        </Button>
        {tp.mode === 'pct' ? (
          <Button variant="accent"
            onClick={() => onSubmit('pct')}
            disabled={pctDisabled}
            aria-describedby={pctInvalid ? 'tp-edit-pct-error' : undefined}
          >
            {busy ? 'Placing...' : 'Set TP%'}
          </Button>
        ) : (
          <Button variant="accent"
            onClick={() => onSubmit('price')}
            disabled={priceDisabled}
            aria-describedby={priceInvalid ? 'tp-edit-price-error' : undefined}
          >
            {busy ? 'Placing...' : 'Set Price'}
          </Button>
        )}
      </div>
    </ModalDialog>
  )
}

export default memo(TpEditDialog)
