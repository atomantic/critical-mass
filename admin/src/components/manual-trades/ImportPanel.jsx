import Button from '../ui/Button'
import { formatUsd, formatPrice } from '../../utils/format.mjs'
import PairMatch from './PairMatch'
import { truncId } from './tradeRules'

/** Import one unaccounted order as an orphan or as a pair; `panel` comes from useImportPanel. */
function ImportPanel({ panel, baseCurrency, quoteCurrency }) {
  const {
    importModal, setImportModal,
    importTab, setImportTab, selectedMatch, setSelectedMatch,
    importMode, setImportMode, recoveryBuyPrice, setRecoveryBuyPrice,
    existingBuyOrderId, setExistingBuyOrderId, createBody, setCreateBody,
    importNote, setImportNote, importError, setImportError,
    matchSuggestions, toggleMatchSelection, handleImport, importBtnState,
  } = panel

  return (
    <div className="bg-gray-900/60 rounded-lg p-4 border border-purple-500/30">
      <h4 className="text-xs font-medium text-purple-400 mb-3">
        Import {importModal.side.toUpperCase()}: {truncId(importModal.orderId)}
      </h4>

      {/* Order summary */}
      <div className="grid grid-cols-3 gap-3 mb-3 text-xs">
        <div>
          <span className="text-gray-400">Size:</span>
          <span className="ml-1 text-gray-300">{importModal.totalBtc.toFixed(8)} {baseCurrency}</span>
        </div>
        <div>
          <span className="text-gray-400">Price:</span>
          <span className="ml-1 text-gray-300">{formatPrice(importModal.avgPrice)}</span>
        </div>
        <div>
          <span className="text-gray-400">Total:</span>
          <span className="ml-1 text-gray-300">{formatUsd(importModal.totalUsdc)}</span>
        </div>
      </div>

      {/* Tab selector */}
      <div className="flex gap-2 mb-3">
        <Button
          onClick={() => { setImportTab('orphan'); setSelectedMatch(null) }}
          variant={importTab === 'orphan' ? 'soft-purple' : 'secondary'} size="xs"
        >
          Import as Orphan
        </Button>
        <Button
          onClick={() => setImportTab('pair')}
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
          {importModal.side === 'sell' ? (
            <>
              {/* Existing sell orphan flow */}
              <div className="flex gap-2 mb-3">
                <Button
                  onClick={() => setImportMode('place')}
                  variant={importMode === 'place' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Place Recovery Buy
                </Button>
                <Button
                  onClick={() => setImportMode('link')}
                  variant={importMode === 'link' ? 'soft-purple' : 'secondary'} size="xs"
                >
                  Link Existing Buy
                </Button>
              </div>

              {importMode === 'place' ? (
                <div className="mb-3">
                  <label htmlFor="recovery-buy-price" className="block text-2xs text-gray-400 mb-1">Recovery Buy Limit Price ({quoteCurrency})</label>
                  <input
                    id="recovery-buy-price"
                    type="number"
                    value={recoveryBuyPrice}
                    onChange={(e) => {
                      setRecoveryBuyPrice(e.target.value)
                      setImportError(null)
                    }}
                    aria-invalid={Boolean(importError)}
                    aria-describedby={importError ? 'manual-trade-import-error' : undefined}
                    placeholder={`Price per ${baseCurrency}`}
                    className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300"
                  />
                  <div className="text-2xs text-gray-400 mt-0.5">
                    Will place a good-till-cancelled limit buy for {importModal.totalBtc.toFixed(8)} {baseCurrency}
                  </div>
                </div>
              ) : (
                <div className="mb-3">
                  <label htmlFor="existing-buy-order-id" className="block text-2xs text-gray-400 mb-1">Existing Buy Order ID</label>
                  <input
                    id="existing-buy-order-id"
                    type="text"
                    value={existingBuyOrderId}
                    onChange={(e) => setExistingBuyOrderId(e.target.value)}
                    placeholder="e.g. abc123-def456-..."
                    className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300 font-mono"
                  />
                </div>
              )}
            </>
          ) : (
            /* Buy orphan flow */
            <div className="mb-3">
              <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={createBody}
                  onChange={(e) => setCreateBody(e.target.checked)}
                  className="rounded-sm border-gray-600 bg-gray-700"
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
          order={importModal}
          suggestions={matchSuggestions}
          selectedMatch={selectedMatch}
          onToggle={toggleMatchSelection}
          baseCurrency={baseCurrency}
        />
      )}

      {/* Note field */}
      <div className="mb-3">
        <label htmlFor="import-note" className="block text-2xs text-gray-400 mb-1">Note (optional)</label>
        <input
          id="import-note"
          type="text"
          maxLength={500}
          value={importNote}
          onChange={(e) => setImportNote(e.target.value)}
          placeholder="e.g. Manual rebalancing"
          className="w-full px-2 py-1 bg-gray-700 border border-gray-600 rounded-sm text-xs text-gray-300"
        />
      </div>

      {/* Action buttons */}
      {importError && importTab === 'orphan' && importMode === 'place' && (
        <p id="manual-trade-import-error" role="alert" className="mb-2 text-xs text-red-400">{importError}</p>
      )}
      <div className="flex gap-2">
        <Button
          onClick={handleImport}
          disabled={importBtnState.disabled}
          variant="soft-purple" size="xs" className="font-medium"
        >
          {importBtnState.label}
        </Button>
        <Button
          onClick={() => setImportModal(null)}
          variant="secondary" size="xs"
        >
          Cancel
        </Button>
      </div>
    </div>
  )
}

export default ImportPanel
