import { useId, useState } from 'react'
import Button from '../ui/Button'
import ConfirmDialog from '../ui/ConfirmDialog'
import AddFundModal from '../AddFundModal'
import { FormInput } from '../ui/FormControls'
import findFund from '../../utils/findFund'

function RemoveFundStorageNotice({ exchange, pair }) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()
  return (
    <div className="text-gray-400 text-xs mb-4 space-y-2">
      <p>
        To add this pair again later, move or archive its saved data on the gateway host first so the new fund starts clean.
      </p>
      <div>
        <Button
          type="button"
          variant="quiet-muted"
          size="xs"
          aria-expanded={showDetails}
          aria-controls={detailsId}
          onClick={() => setShowDetails(open => !open)}
        >
          {showDetails ? 'Hide technical details' : 'Technical details'}
        </Button>
      </div>
      {showDetails && (
        <div id={detailsId} className="rounded-sm border border-gray-700 bg-gray-950/60 px-2.5 py-2 space-y-1">
          <div>Path relative to the app folder on the gateway machine:</div>
          <code className="block font-mono wrap-anywhere text-gray-300">data/{exchange}/{pair}/</code>
        </div>
      )}
    </div>
  )
}

// Fund lifecycle confirmation dialogs (close, remove, reset dry-run) and the
// Add Fund modal, in the DOM order the shell has always used. The lifecycle
// dialogs follow `fundActions` from useFundController: one open dialog, one
// pending action and one inline error.
export default function FundLifecycleDialogs({
  currentExchange, currentPair, exchanges, navigate, addToast, fetchExchanges,
  addFundDialogOpen, setAddFundDialogOpen, onCloseAddFund, resumeAddFundDraft = false, initialAddFundDraft = null, fundActions,
}) {
  const handleCloseAddFund = onCloseAddFund ?? (() => setAddFundDialogOpen?.(false))
  const { pendingAction, openDialog, dialogError, closeFundReason, setCloseFundReason, confirm, cancel } = fundActions
  const closing = pendingAction === 'close'
  return (
    <>
      {/* Close Fund confirmation dialog */}
      {openDialog === 'close' && (
        <ConfirmDialog
          id="close-fund"
          title={<>Close <span className="font-mono text-yellow-400">{currentExchange}/{currentPair}</span>?</>}
          description={<>
            This blocks all new buys and cancels any resting buy orders. Take-profit orders stay in place.
            The fund closes automatically once every open position has sold. If it holds no positions,
            it closes as soon as any resting buys are cancelled and outstanding orders settle.
          </>}
          descriptionClassName="text-gray-300 text-sm mb-2"
          confirmLabel="Close Fund"
          busyLabel="Closing..."
          confirmVariant="warning"
          busy={closing}
          error={dialogError}
          onConfirm={confirm}
          onClose={cancel}
        >
          <p className="text-gray-400 text-xs mb-4">
            You can reactivate the fund while it is still draining, or reopen it after it closes.
            Cancelled buy orders are not restored.
          </p>
          <FormInput
            id="close-fund-reason"
            density="standard"
            className="mb-4"
            label="Reason (optional)"
            value={closeFundReason}
            onChange={setCloseFundReason}
            onKeyDown={(e) => e.key === 'Enter' && !closing && confirm()}
            placeholder="e.g. winding down for tax season"
            disabled={closing}
          />
        </ConfirmDialog>
      )}

      {/* Add Fund modal (triggered from Overview or ExchangeSelector) */}
      <AddFundModal
        open={addFundDialogOpen}
        restoreDraft={resumeAddFundDraft}
        initialDraft={initialAddFundDraft}
        onClose={handleCloseAddFund}
        exchanges={exchanges}
        onCreated={async ({ exchange, pair }) => {
          const funds = await fetchExchanges()
          const fundAvailable = funds && findFund(funds, exchange, pair)
          if (fundAvailable) navigate(`/${exchange}/${pair}`)
          addToast({
            type: 'success',
            title: `Fund created: ${exchange}/${pair}`,
            message: 'Check API keys and config, then press Start to begin trading.',
          })
          if (!fundAvailable) {
            addToast({
              type: 'warning',
              title: 'Fund list not refreshed',
              message: `${exchange}/${pair} was created, but the fund list does not show it yet. Reload the page before making more changes.`,
            })
          }
        }}
      />

      {openDialog === 'remove' && (
        <ConfirmDialog
          id="remove-fund"
          title={<>Remove <span className="font-mono text-red-400">{currentExchange}/{currentPair}</span>?</>}
          description={<>
            This removes the fund from the dashboard. Its trading history and backups are kept intact.
          </>}
          confirmLabel="Remove fund"
          busyLabel="Removing…"
          busy={pendingAction === 'remove'}
          error={dialogError}
          onConfirm={confirm}
          onClose={cancel}
        >
          <RemoveFundStorageNotice exchange={currentExchange} pair={currentPair} />
        </ConfirmDialog>
      )}

      {/* Reset Dry-Run confirmation dialog */}
      {openDialog === 'reset' && (
        <ConfirmDialog
          id="reset-dry-run"
          title="Reset Dry-Run State"
          description={<>Clear simulated trading history for <span className="font-mono text-purple-400">{currentExchange}/{currentPair}</span>?</>}
          confirmLabel="Reset Dry-Run"
          busyLabel="Resetting…"
          confirmVariant="purple"
          busy={pendingAction === 'reset'}
          error={dialogError}
          onConfirm={confirm}
          onClose={cancel}
        >
          <p className="text-gray-400 text-xs mb-4">
            This removes the simulated position, orders and history, and returns settings tuned during the simulation to their saved values. Live positions and fills are not affected.
          </p>
        </ConfirmDialog>
      )}
    </>
  )
}
