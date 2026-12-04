import ConfirmDialog from '../ui/ConfirmDialog'
import AddFundModal from '../AddFundModal'
import { FormInput } from '../ui/FormControls'
import findFund from '../../utils/findFund'

// Fund lifecycle confirmation dialogs (close, reopen, remove, reset dry-run) and the
// Add Fund modal, in the DOM order the shell has always used. The lifecycle
// dialogs follow `fundActions` from useFundController: one open dialog, one
// pending action and one inline error.
export default function FundLifecycleDialogs({
  currentExchange, currentPair, exchanges, navigate, addToast, fetchExchanges,
  addFundDialogOpen, setAddFundDialogOpen, fundActions,
}) {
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
            This blocks all new entries immediately. Existing take-profit orders
            will remain in place, and the fund will close automatically
            after the current cycle's TP fills.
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
            You can reopen the fund later, but it will not auto-resume on engine restart.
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
        onClose={() => setAddFundDialogOpen(false)}
        exchanges={exchanges}
        onCreated={async ({ exchange, pair }) => {
          const funds = await fetchExchanges()
          const fundAvailable = funds && findFund(funds, exchange, pair)
          if (fundAvailable) navigate(`/${exchange}/${pair}/config`)
          addToast({
            type: 'success',
            title: `Fund created: ${exchange}/${pair}`,
            message: 'Review the config, then press Start in the fund header to begin trading.',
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

      {/* Reopen Fund confirmation dialog */}
      {openDialog === 'reopen' && (
        <ConfirmDialog
          id="reopen-fund"
          title={<>Reopen <span className="font-mono text-blue-400">{currentExchange}/{currentPair}</span>?</>}
          description={<>
            This restores the fund's lifecycle to <span className="text-green-400">active</span> so the
            regime engine can run again.
          </>}
          descriptionClassName="text-gray-300 text-sm mb-2"
          confirmLabel="Reopen Fund"
          busyLabel="Reopening..."
          variant="default"
          busy={pendingAction === 'reopen'}
          error={dialogError}
          onConfirm={confirm}
          onClose={cancel}
        >
          <p className="text-gray-400 text-xs mb-4">
            Reopening does <strong>not</strong> restart the engine. After confirming, click
            <span className="font-mono text-green-400"> Start </span>
            to resume trading.
          </p>
        </ConfirmDialog>
      )}

      {openDialog === 'remove' && (
        <ConfirmDialog
          id="remove-fund"
          title={<>Remove <span className="font-mono text-red-400">{currentExchange}/{currentPair}</span>?</>}
          description={<>
            This removes the fund from the dashboard. Its history stays in the data directory and in backups.
            To add the same pair again, first move or archive its data directory.
          </>}
          confirmLabel="Remove fund"
          busyLabel="Removing…"
          busy={pendingAction === 'remove'}
          error={dialogError}
          onConfirm={confirm}
          onClose={cancel}
        >
          <p className="text-gray-400 text-xs mb-4">
            Restart the exchange engine after removal to clear any remaining background monitoring for this fund.
          </p>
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
            This wipes the in-memory dry-run history. Live positions and fills are not affected.
          </p>
        </ConfirmDialog>
      )}
    </>
  )
}
