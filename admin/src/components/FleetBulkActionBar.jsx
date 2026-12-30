import { memo } from 'react'
import Button from './ui/Button'

const FleetBulkActionBar = memo(function FleetBulkActionBar({
  selectedCount,
  selectableVisibleCount,
  allVisibleSelected,
  eligibleCounts,
  busy = false,
  onSelectAllVisible,
  onClearSelection,
  onAction,
}) {
  if (selectedCount <= 0) return null

  return (
    <section
      aria-label="Bulk fund actions"
      className="bg-gray-800 border border-blue-500/50 rounded-lg px-3.5 py-2.5 mb-4 flex flex-wrap items-center justify-between gap-3"
    >
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className="font-medium text-white tabular-nums" role="status">
          {selectedCount} selected
        </span>
        <Button
          type="button"
          variant="link"
          size="xs"
          disabled={busy || allVisibleSelected || selectableVisibleCount === 0}
          onClick={onSelectAllVisible}
          className="px-1 font-medium"
        >
          Select all visible ({selectableVisibleCount})
        </Button>
        <Button
          type="button"
          variant="quiet"
          size="xs"
          disabled={busy}
          onClick={onClearSelection}
          className="px-1 font-medium"
        >
          Clear
        </Button>
      </div>

      <div role="group" aria-label="Bulk lifecycle commands" className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="soft-danger"
          size="xs"
          disabled={busy || eligibleCounts.stop === 0}
          onClick={() => onAction('stop')}
          className="border border-red-500/30 font-medium rounded-md"
        >
          Stop ({eligibleCounts.stop})
        </Button>
        <Button
          type="button"
          variant="soft-success"
          size="xs"
          disabled={busy || eligibleCounts.start === 0}
          onClick={() => onAction('start')}
          className="border border-green-500/30 font-medium rounded-md"
        >
          Start ({eligibleCounts.start})
        </Button>
        <Button
          type="button"
          variant="soft-primary"
          size="xs"
          disabled={busy || eligibleCounts.reactivate === 0}
          onClick={() => onAction('reactivate')}
          className="font-medium rounded-md"
        >
          Reactivate ({eligibleCounts.reactivate})
        </Button>
      </div>
    </section>
  )
})

export default FleetBulkActionBar
