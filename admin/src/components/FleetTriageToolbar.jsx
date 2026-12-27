import { memo } from 'react'
import Button from './ui/Button'
import ClearableFilterInput from './ui/ClearableFilterInput'
import SegmentedControl from './ui/SegmentedControl'
import { formatExchangeName } from './exchangeStyles'
import { SORT_OPTIONS, TRIAGE_FILTERS } from '../utils/fleetTriage.mjs'

const VIEW_OPTIONS = [
  { value: 'cards', label: 'Cards' },
  { value: 'table', label: 'Table' },
]

const FleetTriageToolbar = memo(function FleetTriageToolbar({
  triageFilter,
  onTriageFilterChange,
  triageCounts,
  searchQuery = '',
  onSearchQueryChange,
  exchangeFilter,
  onExchangeFilterChange,
  activeExchanges,
  sortField,
  sortDir,
  onSortFieldChange,
  onToggleSortDir,
  viewMode,
  onViewModeChange,
}) {
  const exchangeOptions = exchangeFilter !== 'all' && !activeExchanges.includes(exchangeFilter)
    ? [...activeExchanges, exchangeFilter]
    : activeExchanges

  return (
    <section
      aria-label="Fleet triage controls"
      className="bg-gray-800 border border-gray-700 rounded-lg px-3.5 py-2.5 mb-4 flex flex-wrap items-center justify-between gap-3"
    >
      {/* Left: triage filter chips with live counts */}
      <div role="group" aria-label="Fund status filters" className="flex flex-wrap items-center gap-1.5">
        {TRIAGE_FILTERS.map((chip) => {
          const count = triageCounts[chip.id] ?? 0
          const isActive = triageFilter === chip.id
          const isAttentionHighlight = chip.id === 'attention' && count > 0 && !isActive
          const chipClass = isActive
            ? 'bg-blue-600/25 text-blue-200 border border-blue-500/50 hover:bg-blue-600/35'
            : isAttentionHighlight
              ? 'bg-amber-900/30 text-amber-200 border border-amber-600/50 hover:bg-amber-900/50'
              : 'bg-gray-900/70 text-gray-300 border border-gray-700 hover:bg-gray-700/80 hover:text-white'

          return (
            <Button
              key={chip.id}
              type="button"
              variant="outline"
              size="xs"
              aria-pressed={isActive}
              onClick={() => onTriageFilterChange(chip.id)}
              className={`rounded-md font-medium gap-1 ${chipClass}`}
            >
              <span>{chip.label}</span>
              <span className={isActive ? 'text-blue-200' : isAttentionHighlight ? 'text-amber-300' : 'text-gray-400'}>
                ({count})
              </span>
            </Button>
          )
        })}
      </div>

      {/* Right: pair/asset search, exchange filter, sort selector + direction toggle, Cards/Table toggle */}
      <div className="flex flex-wrap items-center gap-2">
        {onSearchQueryChange && (
          <ClearableFilterInput
            aria-label="Search funds by pair or asset"
            value={searchQuery}
            onChange={onSearchQueryChange}
            placeholder="Search pair or asset…"
            clearLabel="Clear search"
            clearTitle="Clear search"
            className="w-44 sm:w-52"
            inputClass="!bg-gray-900 min-h-11 md:pointer-fine:min-h-8 text-xs rounded-md"
          />
        )}
        <select
          aria-label="Filter by exchange"
          value={exchangeFilter}
          onChange={(event) => onExchangeFilterChange(event.target.value)}
          className="min-h-11 md:pointer-fine:min-h-8 bg-gray-900 border border-gray-600 text-gray-200 text-xs rounded-md px-2.5 py-1.5 focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          <option value="all">All exchanges</option>
          {exchangeOptions.map((exchange) => (
            <option key={exchange} value={exchange}>
              {formatExchangeName(exchange)}
            </option>
          ))}
        </select>

        <div className="inline-flex items-center gap-1">
          <select
            aria-label="Sort funds"
            value={sortField}
            onChange={(event) => onSortFieldChange(event.target.value)}
            className="min-h-11 md:pointer-fine:min-h-8 bg-gray-900 border border-gray-600 text-gray-200 text-xs rounded-md px-2.5 py-1.5 focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                Sort: {option.label}
              </option>
            ))}
          </select>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={onToggleSortDir}
            aria-label={sortDir === 'asc' ? 'Sort ascending; click to sort descending' : 'Sort descending; click to sort ascending'}
            title={sortDir === 'asc' ? 'Ascending' : 'Descending'}
            className="border border-gray-600 bg-gray-900 hover:bg-gray-700 text-gray-200 font-mono"
          >
            {sortDir === 'asc' ? '↑' : '↓'}
          </Button>
        </div>

        <SegmentedControl
          label="View mode"
          options={VIEW_OPTIONS}
          value={viewMode}
          onChange={onViewModeChange}
          size="xs"
          className="inline-flex rounded-md bg-gray-900 p-0.5 border border-gray-700 gap-0.5"
        />
      </div>
    </section>
  )
})

export default FleetTriageToolbar
