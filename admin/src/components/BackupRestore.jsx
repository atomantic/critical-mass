import { useOwnedResource } from '../hooks/useOwnedResource'
import { useMutationLocks } from '../hooks/useMutationLocks'
import RetryBanner from './ui/RetryBanner'
import StatusAlert from './ui/StatusAlert'
import StatusBadge from './ui/StatusBadge'
import TechnicalDetails from './ui/TechnicalDetails'
import LoadingState from './ui/LoadingState'
import Card from './ui/Card'
import SettingsPageLayout from './ui/SettingsPageLayout'
import WorkspaceTabs from './ui/WorkspaceTabs'
import CollapsibleSection from './ui/CollapsibleSection'
import SegmentedControl from './ui/SegmentedControl'
import { useTablePagination, TablePaginationNav } from './ui/TablePagination'
import { FormCheckbox, FormInput, FormSelect } from './ui/FormControls'
import { useDraftConfig } from '../hooks/useDraftConfig'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { RouterContext } from '../lib/routerContext'
import { Link } from '../lib/router'
import { formatBytes, formatDateTime } from '../utils/format.mjs'
import { plural } from '../utils/plural.mjs'
import { pairQuery } from '../utils/api'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../utils/apiClient'
import { formatExchangeName } from './exchangeStyles'
import { formatHttpStatusError, formatOperatorErrorText, formatOperatorReason, scrubOperatorErrorText } from '../utils/formatOperatorError.mjs'
import { formatDroppedFieldLabel, formatLayoutConflictSummary } from '../utils/backupCompatibilityFormat.mjs'
import ConfirmDialog from './ui/ConfirmDialog'
import DestructiveConfirmation from './ui/DestructiveConfirmation'
import ScrollableTableRegion from './ui/ScrollableTableRegion'
import Button from './ui/Button'
import ToggleSwitch from './ui/ToggleSwitch'
import { useNotify, useToast } from './useToast'
import { backup as backupSection } from '../../../shared/settings-sections.mjs'
import { validateFields } from '../utils/formValidation.mjs'
import { computeBackupDiffItems } from '../utils/settingsDiff.mjs'

const BACKUP_MUTATION_LOCK = 'backup-mutation'
const SNAPSHOTS_PAGE_SIZE = 10
const VALID_TABS = new Set(['snapshots', 'archives', 'settings'])
const GROUP_BY_OPTIONS = [
  { value: 'time', label: 'By time' },
  { value: 'fund', label: 'By fund' },
]

function parseBackupSearchParams(search) {
  const params = new URLSearchParams(search || '')
  const rawTab = params.get('tab')?.trim()
  const tab = VALID_TABS.has(rawTab) ? rawTab : 'snapshots'
  const fund = params.get('fund')?.trim() || ''
  return { tab, fund }
}

function fundKeyOf(exchange, pair) {
  return `${exchange}/${pair}`
}

function fundLabelOf(exchange, pair) {
  return `${exchange} · ${pair}`
}

function parseFundKey(fundKey) {
  if (!fundKey) return null
  const slashIndex = fundKey.indexOf('/')
  if (slashIndex <= 0 || slashIndex === fundKey.length - 1) return null
  return {
    exchange: fundKey.slice(0, slashIndex),
    pair: fundKey.slice(slashIndex + 1),
  }
}

function fundDashboardPath(exchange, pair) {
  return `/${encodeURIComponent(exchange)}/${encodeURIComponent(pair)}`
}

function FundLink({ to, className, children }) {
  const router = useContext(RouterContext)
  if (router) return <Link to={to} className={className}>{children}</Link>
  return <a href={to} className={className}>{children}</a>
}

// Accessible name of a row's "Restore Fund State" button, which repeats per row.
function fundRestoreLabel(exchange, pair, snapshotId) {
  return `Restore fund state for ${fundKeyOf(exchange, pair)} from ${snapshotId}`
}

function fundInspectInvalidLabel(exchange, pair, snapshotId) {
  return `Inspect invalid snapshot ${snapshotId} for ${fundKeyOf(exchange, pair)}`
}

function SnapshotVerificationBadge({ status }) {
  if (status === 'invalid') {
    return (
      <StatusBadge tone="closed" appearance="soft" size="compact">
        Invalid
      </StatusBadge>
    )
  }
  if (status === 'manifest-only') {
    return (
      <StatusBadge tone="muted" appearance="soft" size="compact">
        Manifest only
      </StatusBadge>
    )
  }
  return null
}

const LOCK_ICON = (
  <svg
    aria-hidden="true"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className="w-3.5 h-3.5 shrink-0"
  >
    <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
)

// Retention bounds come from the same declaration the server validates with.
const { maxBackups: MAX_BACKUPS, fundStateMaxBackups: MAX_FUND_STATE_BACKUPS } = backupSection.schema
const BACKUP_VALIDATION_RULES = {
  maxBackups: MAX_BACKUPS,
  fundStateMaxBackups: MAX_FUND_STATE_BACKUPS,
}

const readBackups = async options => {
  const result = await apiGet('/api/backups', options)
  return result.ok || result.status === 0
    ? result
    : { ...result, error: formatHttpStatusError(result.status, { prefix: 'Failed to load backups' }) }
}

const INTERVAL_OPTIONS = [
  { label: '6 hours', value: 6 * 60 * 60 * 1000 },
  { label: '12 hours', value: 12 * 60 * 60 * 1000 },
  { label: '24 hours', value: 24 * 60 * 60 * 1000 },
  { label: '48 hours', value: 48 * 60 * 60 * 1000 },
]

const FUND_STATE_INTERVAL_OPTIONS = [
  { label: '1 hour', value: 60 * 60 * 1000 },
  { label: '2 hours', value: 2 * 60 * 60 * 1000 },
  { label: '6 hours', value: 6 * 60 * 60 * 1000 },
  { label: '12 hours', value: 12 * 60 * 60 * 1000 },
]

// Operator names for the scheduler's backup kinds; an unknown kind shows its key.
const SCHEDULED_BACKUP_LABELS = new Map([['archive', 'Scheduled full backup'], ['fundState', 'Fund-state snapshot']])

// The word follows the snapshot interval: "Hourly" only when the interval really is one hour.
function fundStateRetentionHint(intervalMs) {
  const hours = intervalMs / (60 * 60 * 1000)
  if (!Number.isFinite(hours) || hours <= 0) return 'Recovery points retained'
  return hours === 1 ? 'Hourly recovery points retained' : `Recovery points retained every ${hours} hours`
}

function formatRestoreToast(data, fallback, extra = []) {
  const base = data.message || fallback
  const summary = data.forced
    ? `${base} — Forced restore while ${plural(data.unconfirmed?.length || 0, 'engine')} did not confirm shutdown; verify your data before restarting engines.`
    : base
  return [summary, ...extra, ...(data.warnings || [])].join(' ')
}

// Codes the server uses for an unexpected exception, so how far it got is unknown.
const UNKNOWN_OUTCOME_RESTORE_CODES = new Set(['restore-error', 'restore-failed'])

function describeRestoreFailure(result, data, prefix) {
  const serverText = formatOperatorErrorText(data.error)
  if (data.code === 'fund-removal-unacknowledged') {
    // Nothing was written. Surfaces if the removal set changed server-side
    // since the preflight ran. Reopening the dialog loads the new list.
    return serverText || 'The list of funds to remove changed. Reopen the restore dialog to review it.'
  }
  if (data.rolledBack === false || data.code === 'restore-incomplete-recovery') {
    // data/ may be a mix of archive-era and current-era files. Say so plainly —
    // the recovery artifacts are retained and every startup retries the rollback (#431).
    const detail = serverText || 'Restore failed and could not be rolled back.'
    return `${detail} Do NOT start engines: restart the gateway to retry the rollback, and keep the retained recovery files until it succeeds.`
  }
  // A coded failure states its own outcome; a generic "may have been applied" would contradict it.
  const outcomeKnown = data.code && serverText && !UNKNOWN_OUTCOME_RESTORE_CODES.has(data.code)
  return `${prefix}${outcomeKnown ? serverText : describeMutationFailure(result)}`
}

// A fund left stopped leaves the engine registry, so a retry cannot report it
// again: carry it forward until a reply says it was restarted.
function mergeStillStopped(previous = [], data) {
  const byFund = new Map(previous.map(entry => [entry.fund, entry]))
  for (const fund of data.restartedEngines || []) byFund.delete(fund)
  for (const entry of data.restartFailed || []) byFund.set(entry.fund, entry)
  return [...byFund.values()]
}

function SchedulerFailuresAlert({ failures }) {
  const rows = failures.map(([kind, { lastFailure, consecutiveFailures }]) => {
    const rawError = lastFailure?.error || ''
    const scrubbedRaw = scrubOperatorErrorText(rawError)
    const formattedError = formatOperatorErrorText(rawError) || scrubbedRaw
    const hasTechnicalDetail = Boolean(scrubbedRaw && formattedError !== scrubbedRaw)
    return { kind, lastFailure, consecutiveFailures, scrubbedRaw, formattedError, hasTechnicalDetail }
  })
  const technicalItems = rows
    .filter(row => row.hasTechnicalDetail)
    .map(({ scrubbedRaw, consecutiveFailures }) => `${scrubbedRaw} · attempt ${consecutiveFailures}`)

  return (
    <StatusAlert tone="error" className="overflow-hidden">
      <p className="font-medium">Scheduled backups are failing</p>
      <ul className="mt-2 list-disc pl-5 text-sm wrap-break-word">
        {rows.map(({ kind, lastFailure, consecutiveFailures, formattedError }) => (
          <li key={kind}>
            {SCHEDULED_BACKUP_LABELS.get(kind) ?? kind}: {plural(consecutiveFailures, 'consecutive failure')}, last at{' '}
            {formatDateTime(lastFailure.at, 'local')} — {formattedError}
          </li>
        ))}
      </ul>
      {technicalItems.length > 0 && (
        <TechnicalDetails
          items={technicalItems}
          tone="error"
          className="-mx-3 -mb-3 mt-3"
        />
      )}
    </StatusAlert>
  )
}

const FILE_ACTION_META = {
  replace: { label: 'Replace', className: 'text-amber-300' },
  add: { label: 'Add', className: 'text-emerald-400' },
  remove: { label: 'Remove', className: 'text-red-300' },
  unchanged: { label: 'Unchanged', className: 'text-gray-400' },
}

function formatRegimeModeLabel(mode) {
  if (!mode) return '—'
  const lower = String(mode).toLowerCase()
  return lower.charAt(0).toUpperCase() + lower.slice(1)
}

function FundStateDiffPreview({ preview, onRefresh, refreshing = false, disabled = false }) {
  if (!preview) return null
  const hasDiff = Boolean(preview.diff && preview.live && preview.snapshot)
  const inspectedLabel = preview.inspectedAt ? formatDateTime(preview.inspectedAt, 'local') : null

  if (!hasDiff) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs text-gray-400">
        <span>
          {inspectedLabel ? `Checked ${inspectedLabel}` : 'Pre-restore check'}
        </span>
        {onRefresh && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            touchTarget="always"
            disabled={disabled || refreshing}
            onClick={onRefresh}
          >
            Refresh
          </Button>
        )}
      </div>
    )
  }

  const { live, snapshot, diff, files = [] } = preview
  const liveFillsUnavailable = live.fillCount === null
  const liveRegimeUnavailable = live.regimeAvailable === false
  const liveManualUnavailable = live.manualTradeCount === null
  const liveIntentsUnavailable = live.placementIntentCount === null

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">
            Pre-Restore State Diff
          </h4>
          {onRefresh && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              touchTarget="always"
              disabled={disabled || refreshing}
              onClick={onRefresh}
            >
              Refresh
            </Button>
          )}
        </div>
        <p className="text-xs text-gray-400">
          {inspectedLabel
            ? `Advisory preview as of ${inspectedLabel}. Live state can change before engines stop for restore.`
            : 'Advisory preview. Live state can change before engines stop for restore.'}
        </p>
        <div className="border border-gray-700/80 rounded-md overflow-hidden bg-gray-900/70">
          <ScrollableTableRegion aria-label="Pre-restore state comparison">
            <table className="w-full min-w-[28rem] text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-gray-700/80 bg-gray-800/70 text-gray-400">
                <th className="py-2 px-3 font-medium">Field</th>
                <th className="py-2 px-3 font-medium">Observed Live</th>
                <th className="py-2 px-3 font-medium">Snapshot</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              <tr>
                <td className="py-2 px-3 text-gray-300 font-medium align-top">Fill Ledger</td>
                <td className="py-2 px-3 text-gray-200 align-top">
                  {liveFillsUnavailable
                    ? <span className="text-amber-300">Unavailable</span>
                    : plural(live.fillCount, 'fill')}
                </td>
                <td className="py-2 px-3 align-top">
                  <div className="text-gray-200">
                    {snapshot.fillCount === null ? '—' : plural(snapshot.fillCount, 'fill')}
                  </div>
                  {diff.fillsRolledBack > 0 && (
                    <div className="mt-1 inline-block text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-sm px-1.5 py-0.5">
                      {plural(diff.fillsRolledBack, 'recent fill')} would be rolled back
                    </div>
                  )}
                  {diff.fillsRolledBack === 0 && diff.fillsRestored > 0 && (
                    <div className="mt-1 inline-block text-[11px] text-blue-300 bg-blue-500/10 border border-blue-500/30 rounded-sm px-1.5 py-0.5">
                      {plural(diff.fillsRestored, 'fill')} would be restored from snapshot
                    </div>
                  )}
                </td>
              </tr>
              <tr>
                <td className="py-2 px-3 text-gray-300 font-medium">Latest Fill</td>
                <td className="py-2 px-3 text-gray-300">
                  {liveFillsUnavailable
                    ? <span className="text-amber-300">Unavailable</span>
                    : (live.newestFillAt ? formatDateTime(live.newestFillAt, 'local') : 'None')}
                </td>
                <td className="py-2 px-3 text-gray-300">
                  {snapshot.newestFillAt ? formatDateTime(snapshot.newestFillAt, 'local') : 'None'}
                </td>
              </tr>
              <tr>
                <td className="py-2 px-3 text-gray-300 font-medium">Regime State</td>
                <td className="py-2 px-3 text-gray-300">
                  {liveRegimeUnavailable
                    ? <span className="text-amber-300">Unavailable</span>
                    : formatRegimeModeLabel(live.regimeMode)}
                </td>
                <td className="py-2 px-3 text-gray-300">
                  {formatRegimeModeLabel(snapshot.regimeMode)}
                </td>
              </tr>
              <tr>
                <td className="py-2 px-3 text-gray-300 font-medium">Manual Trades</td>
                <td className="py-2 px-3 text-gray-300">
                  {liveManualUnavailable
                    ? <span className="text-amber-300">Unavailable</span>
                    : `${live.manualTradeActiveCount ?? live.manualTradeCount} active`}
                </td>
                <td className="py-2 px-3 text-gray-300">
                  {snapshot.manualTradeCount === null
                    ? '—'
                    : `${snapshot.manualTradeActiveCount ?? snapshot.manualTradeCount} active`}
                </td>
              </tr>
              <tr>
                <td className="py-2 px-3 text-gray-300 font-medium">Placement Intents</td>
                <td className="py-2 px-3 text-gray-300">
                  {liveIntentsUnavailable
                    ? <span className="text-amber-300">Unavailable</span>
                    : `${live.placementIntentCount} open`}
                </td>
                <td className="py-2 px-3 text-gray-300">
                  {preview.placementIntentsCaptured === false ? (
                    <>not captured <span className="text-emerald-400">(live kept safe)</span></>
                  ) : liveIntentsUnavailable ? (
                    `${snapshot.placementIntentCount ?? 0} in snapshot`
                  ) : (
                    <>
                      merged with {snapshot.placementIntentCount ?? 0} in snapshot{' '}
                      <span className="text-emerald-400">
                        ({diff.placementIntentsAfterMerge === live.placementIntentCount
                          ? 'kept safe'
                          : `${diff.placementIntentsAfterMerge} after merge`})
                      </span>
                    </>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
          </ScrollableTableRegion>
        </div>
      </div>

      {files.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-gray-400">
            Files to update
          </h4>
          <div className="bg-gray-900/70 border border-gray-700/80 rounded-md px-3 py-1.5 divide-y divide-gray-800 text-xs">
            {files.map(file => {
              const meta = file.mergeUnion
                ? { label: 'Merge union', className: 'text-blue-300' }
                : (FILE_ACTION_META[file.action] ?? { label: file.action, className: 'text-gray-400' })
              return (
                <div key={file.filename} className="py-1.5 flex items-center justify-between gap-2">
                  <span className="font-mono text-gray-200">
                    {file.filename}
                    {file.liveAvailable === false && (
                      <span className="ml-2 font-sans text-[11px] text-amber-300">(live unavailable)</span>
                    )}
                  </span>
                  <span className={`${meta.className} text-[11px] font-medium`}>{meta.label}</span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function DroppedFieldsNotice({ fields }) {
  const labels = fields.map(formatDroppedFieldLabel)

  return (
    <div className="space-y-1.5">
      <p>
        Settings from a newer build will be skipped: {labels.join(', ')}.
      </p>
      <TechnicalDetails
        items={fields}
        tone="neutral"
        compact
        className="rounded-sm border border-gray-700/80"
      />
    </div>
  )
}

function CompatibilityErrorAlert({ error }) {
  const rawError = typeof error === 'string' ? error.trim() : ''
  const scrubbedRaw = scrubOperatorErrorText(rawError)
  const formattedError = rawError ? formatOperatorErrorText(rawError) : ''
  const technicalDetail = scrubbedRaw && formattedError && formattedError !== scrubbedRaw
    ? scrubbedRaw
    : null

  return (
    <StatusAlert
      tone="error"
      variant="banner"
      size="compact"
      className="overflow-hidden"
    >
      <p>
        Archive configuration cannot be applied.{formattedError ? ` ${formattedError}` : ''}
      </p>
      {technicalDetail && (
        <TechnicalDetails
          detail={technicalDetail}
          tone="error"
          compact
          className="-mx-2 -mb-2 mt-2"
        />
      )}
    </StatusAlert>
  )
}

function LayoutConflictsAlert({ conflicts }) {
  const summaries = conflicts.map(formatLayoutConflictSummary)
  const items = conflicts.map(conflict => `${conflict.artifact} (vs ${conflict.existing})`)

  return (
    <StatusAlert
      tone="error"
      variant="banner"
      size="compact"
      className="overflow-hidden"
    >
      <p>
        Resolve conflicting archive copies before restoring: {summaries.join(', ')}.
      </p>
      <TechnicalDetails
        items={items}
        tone="error"
        compact
        className="-mx-2 -mb-2 mt-2"
      />
    </StatusAlert>
  )
}
function RestoreDialog({ blockedWriters, stillStopped, busy, blocked = false, onRestore, children, confirmLabel, ...props }) {
  return (
    <ConfirmDialog
      {...props}
      busy={busy}
      busyLabel="Restoring…"
      confirmVariant="warning"
      confirmLabel={blockedWriters ? 'Retry Restore' : confirmLabel}
      confirmDisabled={blocked}
      onConfirm={() => onRestore(false)}
      touchTarget="always"
      actionsClassName="flex flex-wrap justify-end gap-2"
      extraActions={blockedWriters && (
        <Button variant="destructive" touchTarget="always" loading={busy} disabled={blocked && !busy} onClick={() => onRestore(true)}>
          Force Restore Anyway
        </Button>
      )}
    >
      <div className="space-y-2 mb-4 text-sm text-gray-300">
        {children}
        {blockedWriters && (
          <StatusAlert tone="error">
            <p>These engines did not confirm shutdown. No files were changed.</p>
            <ul className="my-2 list-disc pl-5">
              {blockedWriters.map(w => {
                const exchangeLabel = formatExchangeName(w.exchange) || 'Engine'
                const reasonLabel = formatOperatorReason(w.reason, { exchange: w.exchange, fallback: 'did not confirm shutdown' })
                const errorLabel = w.error ? formatOperatorErrorText(w.error, { exchange: w.exchange }) : ''
                return (
                  <li key={`${w.exchange}:${w.reason}`}>
                    {exchangeLabel} · {reasonLabel}{errorLabel ? ` — ${errorLabel}` : ''}
                  </li>
                )
              })}
            </ul>
            {stillStopped?.length > 0 && (
              <div className="mb-2">
                <p className="font-medium">Still stopped. Restart them from the dashboard.</p>
                <ul className="list-disc pl-5">
                  {stillStopped.map(({ fund, error }) => (
                    <li key={fund}>{fund} — {formatOperatorErrorText(error)}</li>
                  ))}
                </ul>
              </div>
            )}
            <p>Force only after verifying that these engines have stopped. A running engine can overwrite restored data.</p>
          </StatusAlert>
        )}
      </div>
    </ConfirmDialog>
  )
}

function BackupRestore() {
  // Reloads after an action keep the page on screen: a failure with data
  // loaded shows the inline warning, never the full-page error.
  const { data, error, loading, reload, setData } = useOwnedResource(readBackups, {
    key: '/api/backups',
    errorMessage: 'Failed to load backups',
  })
  const router = useContext(RouterContext)
  const locationSearch = router ? router.location.search : (typeof window !== 'undefined' ? window.location.search : '')
  const initialParams = parseBackupSearchParams(locationSearch)
  const [activeTab, setActiveTab] = useState(initialParams.tab)
  const [selectedFund, setSelectedFund] = useState(initialParams.fund)
  const [groupBy, setGroupBy] = useState('time')
  const [snapshotPage, setSnapshotPage] = useState(0)

  useEffect(() => {
    if (!router) return
    const next = parseBackupSearchParams(router.location.search)
    setActiveTab(prev => (prev === next.tab ? prev : next.tab))
    setSelectedFund(prev => (prev === next.fund ? prev : next.fund))
  }, [router, router?.location.search])

  const syncSearchParams = useCallback((nextTab, nextFund) => {
    if (!router) return
    const params = new URLSearchParams(router.location.search)
    if (nextTab && nextTab !== 'snapshots') params.set('tab', nextTab)
    else params.delete('tab')
    if (nextFund) params.set('fund', nextFund)
    else params.delete('fund')
    const query = params.toString()
    const nextUrl = `${router.location.pathname}${query ? `?${query}` : ''}${router.location.hash || ''}`
    const currentUrl = `${router.location.pathname}${router.location.search || ''}${router.location.hash || ''}`
    if (nextUrl !== currentUrl) {
      router.navigate(nextUrl, { replace: true, skipBlocker: true })
    }
  }, [router])

  const handleTabChange = useCallback((nextTab) => {
    setActiveTab(nextTab)
    syncSearchParams(nextTab, selectedFund)
  }, [selectedFund, syncSearchParams])

  const handleFundChange = (nextFund) => {
    setSelectedFund(nextFund)
    setSnapshotPage(0)
    syncSearchParams(activeTab, nextFund)
  }

  const handleGroupByChange = (nextGroupBy) => {
    setGroupBy(nextGroupBy)
    setSnapshotPage(0)
  }

  const backups = useMemo(() => data?.backups || [], [data?.backups])
  const fundStateBackups = useMemo(() => data?.fundStateBackups || [], [data?.fundStateBackups])
  const savedConfig = data ? data.config || {} : null
  const selectedFundParts = useMemo(() => parseFundKey(selectedFund), [selectedFund])

  const fundFilterOptions = useMemo(() => {
    const byKey = new Map()
    for (const snapshot of fundStateBackups) {
      for (const fund of snapshot.funds || []) {
        const key = fundKeyOf(fund.exchange, fund.pair)
        if (!byKey.has(key)) {
          byKey.set(key, fundLabelOf(fund.exchange, fund.pair))
        }
      }
    }
    if (selectedFund && !byKey.has(selectedFund)) {
      const slashIndex = selectedFund.indexOf('/')
      const fallbackLabel = slashIndex > 0
        ? fundLabelOf(selectedFund.slice(0, slashIndex), selectedFund.slice(slashIndex + 1))
        : selectedFund
      byKey.set(selectedFund, fallbackLabel)
    }
    const sorted = Array.from(byKey.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([value, label]) => ({ value, label }))
    return [{ value: '', label: 'All funds' }, ...sorted]
  }, [fundStateBackups, selectedFund])

  const filteredSnapshots = useMemo(() => {
    if (!selectedFund) {
      return fundStateBackups.map(snapshot => {
        const funds = snapshot.funds || []
        const totalFiles = funds.reduce((sum, fund) => sum + (fund.files?.length || 0), 0)
        return { ...snapshot, funds, totalFiles }
      })
    }
    const result = []
    for (const snapshot of fundStateBackups) {
      const matchingFunds = (snapshot.funds || []).filter(
        fund => fundKeyOf(fund.exchange, fund.pair) === selectedFund,
      )
      if (matchingFunds.length === 0) continue
      const totalFiles = matchingFunds.reduce((sum, fund) => sum + (fund.files?.length || 0), 0)
      result.push({ ...snapshot, funds: matchingFunds, totalFiles })
    }
    return result
  }, [fundStateBackups, selectedFund])

  const groupedByFund = useMemo(() => {
    const groups = new Map()
    for (const snapshot of filteredSnapshots) {
      for (const fund of snapshot.funds) {
        const key = fundKeyOf(fund.exchange, fund.pair)
        let group = groups.get(key)
        if (!group) {
          group = {
            key,
            exchange: fund.exchange,
            pair: fund.pair,
            entries: [],
            totalFiles: 0,
          }
          groups.set(key, group)
        }
        const fileCount = fund.files?.length || 0
        group.entries.push({
          snapshotId: snapshot.snapshotId,
          createdAt: snapshot.createdAt,
          snapshotSizeBytes: snapshot.sizeBytes || 0,
          placementIntentsCaptured: snapshot.placementIntentsCaptured,
          verificationStatus: snapshot.verificationStatus,
          verificationError: snapshot.verificationError,
          verifiedAt: snapshot.verifiedAt,
          fileCount,
        })
        group.totalFiles += fileCount
      }
    }
    return Array.from(groups.values()).sort((a, b) => a.key.localeCompare(b.key))
  }, [filteredSnapshots])

  const activeSnapshotRows = groupBy === 'fund' ? groupedByFund : filteredSnapshots
  const {
    pageCount: snapshotPageCount,
    safePage: safeSnapshotPage,
    from: snapshotFrom,
    visibleRows: visibleSnapshotRows,
  } = useTablePagination(activeSnapshotRows, SNAPSHOTS_PAGE_SIZE, snapshotPage, setSnapshotPage)
  // Kinds whose latest scheduled run failed; the server clears each on its next success.
  const schedulerFailures = Object.entries(data?.schedulerStatus ?? {}).filter(([, status]) => status?.lastFailure)
  const [creating, setCreating] = useState(false)
  const [creatingSnapshot, setCreatingSnapshot] = useState(false)
  const [restoredFundBanner, setRestoredFundBanner] = useState(null)
  const restoredBannerGenerationRef = useRef(0)
  const [startingRestoredFund, setStartingRestoredFund] = useState(false)
  const notify = useNotify()
  const { removeToast } = useToast()
  // Sticky "check engine status" warning from the last backup; superseded (and
  // dismissed) by the next backup attempt's own result.
  const backupWarningRef = useRef(null)
  const [restoreTarget, setRestoreTarget] = useState(null)
  const [restoring, setRestoring] = useState(false)
  // Set when the gateway refuses a restore because a writer never confirmed it
  // stopped (HTTP 409 `writers-not-quiesced`). Holds the blocking writers so the
  // operator can see WHAT is still alive before deciding to override (issue #429).
  const [blockedBy, setBlockedBy] = useState(null)
  // Pre-flight result for the selected archive: whether it carries a #430
  // configuration manifest, which funds it would restore, and whether that
  // replays cleanly onto THIS machine's configuration. Read-only — fetched when
  // the operator selects an archive, before any restore is submitted.
  const [deleting, setDeleting] = useState(null)
  const [deleteConfirm, setDeleteConfirm] = useState(null)
  const [fundStateRestoreConfirm, setFundStateRestoreConfirm] = useState(null)
  const [fundStateRestoring, setFundStateRestoring] = useState(false)
  // Same writer-quiescence gate as the full restore (HTTP 409
  // `writers-not-quiesced`), scoped to the fund-state restore dialog so the two
  // flows don't share state.
  const [fundStateBlockedBy, setFundStateBlockedBy] = useState(null)

  const { isLocked, isBusy, runLocked } = useMutationLocks()
  const backupActionBusy = isBusy(BACKUP_MUTATION_LOCK)
  const lockNotice = restoring || fundStateRestoring
    ? 'Restore in progress — backup actions are temporarily locked'
    : startingRestoredFund
      ? 'Starting restored fund — backup actions are temporarily locked'
      : creating
        ? 'Backup in progress — backup actions are temporarily locked'
        : creatingSnapshot
          ? 'Snapshot in progress — backup actions are temporarily locked'
          : deleting
            ? 'Deletion in progress — backup actions are temporarily locked'
            : null

  // A deleted row takes the dialog's focus-return target with it. Once the
  // dialog has closed and the row actions are enabled again, focus the archive
  // that took its place, or the heading when none are left.
  const deletedArchiveIndexRef = useRef(null)
  const archiveListRef = useRef(null)
  const archivesHeadingRef = useRef(null)
  useEffect(() => {
    const index = deletedArchiveIndexRef.current
    if (index === null || deleteConfirm || backupActionBusy) return
    deletedArchiveIndexRef.current = null
    const restoreButtons = archiveListRef.current?.querySelectorAll('[data-archive-restore]') ?? []
    const target = restoreButtons[Math.min(index, restoreButtons.length - 1)] ?? archivesHeadingRef.current
    target?.focus()
  }, [deleteConfirm, backupActionBusy])

  const compatibilityUrl = `/api/backups/${restoreTarget}/compatibility`
  const {
    data: compatibility,
    loading: compatibilityLoading,
    error: compatibilityError,
    reload: reloadCompatibility,
  } = useOwnedResource(async options => {
    const result = await apiGet(compatibilityUrl, options)
    return { ...result, ok: result.ok && result.data?.success }
  }, { key: compatibilityUrl, enabled: Boolean(restoreTarget), errorMessage: 'Request failed' })

  const fundStatePreviewUrl = fundStateRestoreConfirm
    ? `/api/backups/fund-state/${encodeURIComponent(fundStateRestoreConfirm.snapshotId)}/${encodeURIComponent(fundStateRestoreConfirm.exchange)}/${encodeURIComponent(fundStateRestoreConfirm.pair)}/preview`
    : ''
  const {
    data: fundStatePreview,
    loading: fundStatePreviewLoading,
    error: fundStatePreviewError,
    reload: reloadFundStatePreview,
  } = useOwnedResource(async options => {
    const result = await apiGet(fundStatePreviewUrl, options)
    return { ...result, ok: result.ok && result.data?.success }
  }, { key: fundStatePreviewUrl, enabled: Boolean(fundStateRestoreConfirm), errorMessage: 'Request failed' })

  // Reflect strict preview verification outcomes on the affected snapshot row
  // immediately without waiting for a full listing reload.
  useEffect(() => {
    const targetSnapshotId = fundStateRestoreConfirm?.snapshotId
    if (!targetSnapshotId || !fundStatePreview || fundStatePreview.snapshotId !== targetSnapshotId) return
    const isInvalid = fundStatePreview.blocked?.code === 'snapshot-invalid'
    const nextError = isInvalid ? (fundStatePreview.blocked?.error || 'Fund-state snapshot is invalid') : undefined
    const nextVerifiedAt = isInvalid ? fundStatePreview.inspectedAt : undefined
    const serverSnapshotStatus = fundStatePreview.snapshotVerificationStatus
    setData(previous => {
      if (!previous?.fundStateBackups) return previous
      let changed = false
      const nextBackups = previous.fundStateBackups.map(snapshot => {
        if (snapshot.snapshotId !== targetSnapshotId) return snapshot
        if (isInvalid) {
          if (snapshot.verificationStatus === 'invalid' && snapshot.verificationError === nextError) return snapshot
          changed = true
          return {
            ...snapshot,
            verificationStatus: 'invalid',
            verificationError: nextError,
            verifiedAt: nextVerifiedAt,
          }
        }
        const canClearInvalid = serverSnapshotStatus
          ? serverSnapshotStatus !== 'invalid'
          : (snapshot.funds?.length ?? 0) <= 1
        if (snapshot.verificationStatus === 'invalid' && canClearInvalid) {
          changed = true
          const { verificationError: _err, verifiedAt: _at, ...rest } = snapshot
          return { ...rest, verificationStatus: serverSnapshotStatus || 'manifest-only' }
        }
        return snapshot
      })
      return changed ? { ...previous, fundStateBackups: nextBackups } : previous
    })
  }, [fundStatePreview, fundStateRestoreConfirm?.snapshotId, setData])

  const saveConfig = async config => {
    const result = await apiPut('/api/backups/config', config)
    if (!result.ok) throw new Error(describeMutationFailure(result, 'Failed to save settings'))
    if (!result.data?.config) throw new Error('Saved settings could not be confirmed')
    // Adopting the saved config drops any read started before the write, so
    // re-read the lists that read would have refreshed.
    setData(previous => ({ ...previous, config: result.data.config }))
    reload()
    return result.data.config
  }

  const { draft: config, baseline, setField, dirty, saving, reset, submit } = useDraftConfig({ saved: savedConfig, save: saveConfig })
  const diffItems = useMemo(
    () => computeBackupDiffItems({
      draft: config,
      baseline,
      intervalOptions: INTERVAL_OPTIONS,
      fundStateIntervalOptions: FUND_STATE_INTERVAL_OPTIONS,
    }),
    [config, baseline],
  )
  const validationErrors = config
    ? validateFields(
      config,
      Object.fromEntries(Object.entries(BACKUP_VALIDATION_RULES).filter(([key]) => config[key] !== undefined)),
    )
    : {}
  const hasValidationErrors = Object.keys(validationErrors).length > 0
  const handleSave = () => {
    if (!hasValidationErrors) return submit()
  }

  const handleCreateBackup = () => runLocked(BACKUP_MUTATION_LOCK, async () => {
    setCreating(true)
    try {
      const result = await apiPost('/api/backups')
      const data = result.data || {}
      if (backupWarningRef.current !== null) removeToast(backupWarningRef.current)
      backupWarningRef.current = null
      if (result.ok) {
        const created = `Backup created: ${data.filename} (${formatBytes(data.sizeBytes)})`
        if (data.warnings?.length) backupWarningRef.current = notify('warning', `${created}. ${data.warnings.join('. ')}. Check engine status before resuming trading.`, { sticky: true })
        else notify('success', created)
        reload()
      } else {
        const warnings = data.warnings?.length
          ? `. ${data.warnings.join('. ')}. Check engine status before resuming trading.`
          : ''
        notify('error', `Backup failed: ${describeMutationFailure(result)}${warnings}`)
      }
    } finally {
      setCreating(false)
    }
  })

  const handleCreateFundStateSnapshot = () => runLocked(BACKUP_MUTATION_LOCK, async () => {
    setCreatingSnapshot(true)
    try {
      const payload = selectedFundParts
        ? { exchange: selectedFundParts.exchange, pair: selectedFundParts.pair }
        : {}
      const result = await apiPost('/api/backups/fund-state', payload)
      const data = result.data || {}
      if (backupWarningRef.current !== null) removeToast(backupWarningRef.current)
      backupWarningRef.current = null
      if (result.ok && data.success) {
        if (data.snapshotId) {
          const scopeLabel = selectedFundParts
            ? fundLabelOf(selectedFundParts.exchange, selectedFundParts.pair)
            : plural(data.funds?.length || 0, 'fund')
          const created = `Fund-state snapshot created for ${scopeLabel}: ${data.snapshotId} (${formatBytes(data.sizeBytes || 0)})`
          if (data.warnings?.length) {
            backupWarningRef.current = notify('warning', `${created}. ${data.warnings.join('. ')}. Check engine status before resuming trading.`, { sticky: true })
          } else {
            notify('success', created)
          }
          reload()
        } else {
          const scopeLabel = selectedFundParts
            ? fundLabelOf(selectedFundParts.exchange, selectedFundParts.pair)
            : 'configured funds'
          notify('info', `No persisted state files found for ${scopeLabel} yet.`)
        }
      } else {
        const warnings = data.warnings?.length
          ? `. ${data.warnings.join('. ')}. Check engine status before resuming trading.`
          : ''
        notify('error', `Snapshot failed: ${describeMutationFailure(result)}${warnings}`)
      }
    } finally {
      setCreatingSnapshot(false)
    }
  })

  const handleStartRestoredFund = () => {
    if (!restoredFundBanner || startingRestoredFund || isLocked(BACKUP_MUTATION_LOCK)) return
    const { generation, snapshotId, exchange, pair } = restoredFundBanner
    const isSameRestoration = (prev) => Boolean(
      prev
      && prev.generation === generation
      && prev.snapshotId === snapshotId
      && prev.exchange === exchange
      && prev.pair === pair,
    )
    return runLocked(BACKUP_MUTATION_LOCK, async () => {
      setStartingRestoredFund(true)
      setRestoredFundBanner(prev => (isSameRestoration(prev) ? { ...prev, startError: null } : prev))
      try {
        const result = await apiPost(`/api/${encodeURIComponent(exchange)}/regime/start${pairQuery(pair)}`, {}, { allowEmpty: true })
        if (result.ok) {
          if (result.data?.autoClosed) {
            notify('info', `${exchange}/${pair} had already drained and closed automatically.`)
          } else {
            notify('success', `Started ${exchange}/${pair}`)
          }
          setRestoredFundBanner(prev => (isSameRestoration(prev) ? { ...prev, started: true, startError: null } : prev))
        } else {
          const message = describeMutationFailure(result, `Failed to start ${exchange}/${pair}`)
          setRestoredFundBanner(prev => (isSameRestoration(prev) ? { ...prev, startError: message } : prev))
          notify('error', message)
        }
      } finally {
        setStartingRestoredFund(false)
      }
    })
  }

  const runRestore = ({ url, body, setBusy, setBlocked, setTarget, fallback, extra, isErrorTone, failurePrefix = '', onSuccess, reloadAlways = false }) =>
    runLocked(BACKUP_MUTATION_LOCK, async () => {
      setBusy(true)
      let blocked = null
      try {
        const result = await apiPost(url, body)
        const data = result.data || {}
        if (result.ok && data.success) {
          const tone = data.forced || data.warnings?.length || isErrorTone?.(data) ? 'error' : 'success'
          notify(tone, formatRestoreToast(data, fallback(data), extra?.(data)))
          onSuccess?.(data)
          if (!reloadAlways) reload()
        } else if (result.status === 409 && data.code === 'writers-not-quiesced') {
          // Nothing was written. Keep the dialog open and surface the blocking writers inline.
          blocked = data
          // A fund that did not restart, or a writer warning, has to outlive the dialog.
          if (data.restartFailed?.length || data.warnings?.length) {
            notify('error', [formatOperatorErrorText(data.error), ...(data.warnings || [])].join(' '))
          }
        } else {
          notify('error', [describeRestoreFailure(result, data, failurePrefix), ...(data.warnings || [])].join(' '))
        }
      } finally {
        setBusy(false)
        setBlocked(previous => blocked && {
          writers: blocked.unconfirmed || [],
          stillStopped: mergeStillStopped(previous?.stillStopped, blocked),
        })
        if (!blocked) setTarget(null)
      }
      if (reloadAlways) reload()
    })

  const handleRestoreFundState = (snapshotId, exchange, pair, placementIntentsCaptured) => {
    if (isLocked(BACKUP_MUTATION_LOCK)) return
    setFundStateRestoreConfirm({ snapshotId, exchange, pair, placementIntentsCaptured })
  }

  const handleExecuteFundStateRestore = (force) => {
    if (!fundStateRestoreConfirm || fundStateRestoreBlocked) return
    const { snapshotId, exchange, pair, placementIntentsCaptured } = fundStateRestoreConfirm
    const missingPlacementIntents = placementIntentsCaptured === false || fundStatePreview?.placementIntentsCaptured === false
    return runRestore({
      url: `/api/backups/fund-state/${encodeURIComponent(snapshotId)}/${encodeURIComponent(exchange)}/${encodeURIComponent(pair)}/restore`,
      body: { force, ...(missingPlacementIntents ? { acceptMissingPlacementIntents: true } : {}) },
      setBusy: setFundStateRestoring,
      setBlocked: setFundStateBlockedBy,
      setTarget: setFundStateRestoreConfirm,
      isErrorTone: data => data.restartFailed?.length,
      fallback: data => `Restored ${plural(data.filesRestored, 'file')} for ${exchange}/${pair}`,
      onSuccess: () => {
        const generation = ++restoredBannerGenerationRef.current
        setRestoredFundBanner({
          generation,
          snapshotId,
          exchange,
          pair,
          placementIntentsCaptured,
          started: false,
          startError: null,
        })
      },
    })
  }

  const handleDelete = (filename) => {
    if (isLocked(BACKUP_MUTATION_LOCK)) return
    const backup = backups.find(b => b.filename === filename)
    setDeleteConfirm({ filename, sizeBytes: backup?.sizeBytes })
  }

  const handleExecuteDelete = () => {
    if (!deleteConfirm) return
    const { filename } = deleteConfirm
    const index = backups.findIndex(backup => backup.filename === filename)
    return runLocked(BACKUP_MUTATION_LOCK, async () => {
      setDeleting(filename)
      try {
        const result = await apiDelete(`/api/backups/${filename}`, { allowEmpty: true })
        if (!result.ok) {
          const fallback = formatHttpStatusError(result.status, { mutation: true })
          const formatted = describeMutationFailure(result, fallback)
          const err = new Error(`Could not delete ${filename}: ${formatted}`)
          const rawDetail = scrubOperatorErrorText(
            typeof result.data?.error === 'string' && result.data.error.trim()
              ? result.data.error
              : result.error,
          )
          if (rawDetail && formatOperatorErrorText(rawDetail) !== rawDetail) {
            err.technicalDetail = rawDetail
          }
          throw err
        }
        notify('success', `Deleted ${filename}`)
        // Drop the row now, so the focus target does not depend on the re-read.
        setData(previous => ({ ...previous, backups: previous.backups.filter(backup => backup.filename !== filename) }))
        deletedArchiveIndexRef.current = index
        reload()
      } finally {
        setDeleting(null)
      }
    }, {
      onLocked: () => {
        throw new Error('Another backup operation is already in progress.')
      },
    })
  }

  const handleRestore = (force) => {
    if (!restoreTarget || restoreBlocked) return
    return runRestore({
      url: `/api/backups/${restoreTarget}/restore`,
      body: {
        force,
        acceptLegacyWithoutBase: compatibility.legacy === true,
        acknowledgedRemovedFunds: removedFunds.map(fund => `${fund.exchange}/${fund.pair}`),
      },
      setBusy: setRestoring,
      setBlocked: setBlockedBy,
      setTarget: setRestoreTarget,
      fallback: data => `Restored ${plural(data.filesRestored, 'file')}`,
      extra: data => [data.configRestored
        ? 'Fund configuration was restored from the archive manifest.'
        : 'Data files only — this machine kept its existing fund configuration.'],
      failurePrefix: 'Restore failed: ',
      onSuccess: () => {
        restoredBannerGenerationRef.current += 1
        setRestoredFundBanner(null)
      },
      reloadAlways: true,
    })
  }

  const createCancelRestore = (setTarget, setBlocked) => () => { setTarget(null); setBlocked(null) }
  const cancelFundStateRestore = createCancelRestore(setFundStateRestoreConfirm, setFundStateBlockedBy)
  const cancelRestore = createCancelRestore(setRestoreTarget, setBlockedBy)

  const removedFunds = compatibility?.removedFunds ?? []
  const restoreBlocked = compatibilityLoading || !compatibility
    || (!compatibility.compatible && !compatibility.legacy)
    || compatibility.unresolvableLayoutExchanges?.length > 0
    || compatibility.layoutConflicts?.length > 0
  const fundStateRestoreBlocked = fundStatePreviewLoading
    || Boolean(fundStatePreviewError)
    || !fundStatePreview
    || fundStatePreview.restorable === false
    || Boolean(fundStatePreview.blocked)

  const invalidSnapshotCount = useMemo(
    () => fundStateBackups.filter(snapshot => snapshot.verificationStatus === 'invalid').length,
    [fundStateBackups],
  )
  const availableSnapshotCount = fundStateBackups.length - invalidSnapshotCount
  const hasManifestOnlySnapshots = useMemo(
    () => fundStateBackups.some(snapshot => snapshot.verificationStatus === 'manifest-only'),
    [fundStateBackups],
  )

  const workspaceTabs = useMemo(() => [
    {
      id: 'snapshots',
      label: 'Fund-State Snapshots',
      badge: {
        count: availableSnapshotCount,
        label: String(availableSnapshotCount),
        tone: invalidSnapshotCount > 0 ? 'warning' : 'info',
        ariaLabel: invalidSnapshotCount > 0
          ? `${plural(availableSnapshotCount, 'available fund-state snapshot')}, ${plural(invalidSnapshotCount, 'invalid snapshot')}`
          : plural(availableSnapshotCount, 'fund-state snapshot'),
      },
    },
    {
      id: 'archives',
      label: 'Full Archives',
      badge: {
        count: backups.length,
        label: String(backups.length),
        tone: 'info',
        ariaLabel: plural(backups.length, 'full archive'),
      },
    },
    {
      id: 'settings',
      label: 'Settings',
      badge: dirty
        ? { label: 'Unsaved', tone: 'warning', ariaLabel: 'Unsaved settings changes' }
        : undefined,
    },
  ], [availableSnapshotCount, invalidSnapshotCount, backups.length, dirty])

  // The full-page screens are only for a page with no data yet, so a reload
  // never unmounts the page in the middle of an action.
  if (!config && error) {
    return (
      <SettingsPageLayout title="Backups">
        <RetryBanner variant="page" className="h-32" message={error} onRetry={reload} retrying={loading} size="md" />
      </SettingsPageLayout>
    )
  }

  if (!config) {
    return (
      <SettingsPageLayout title="Backups">
        <div className="flex items-center justify-center h-32">
          <LoadingState />
        </div>
      </SettingsPageLayout>
    )
  }

  const renderLockNotice = () => lockNotice && (
    <StatusBadge
      tone="warning"
      appearance="soft"
      role="status"
      icon={LOCK_ICON}
      className="px-3 py-1.5 rounded-lg gap-2 self-start sm:self-auto font-medium"
    >
      {lockNotice}
    </StatusBadge>
  )

  return (
    <SettingsPageLayout
      title="Backups"
      description="Manage scheduled backups, full archives, and fund-state recovery points"
      actions={(
        <Button
          variant="success"
          className="font-medium"
          onClick={handleCreateBackup}
          loading={creating}
          disabled={backupActionBusy && !creating}
        >
          Create Full Archive
        </Button>
      )}
      alert={error && (
        <StatusAlert
          tone="warning"
          action={
            <Button
              variant="warning"
              size="sm"
              className="font-medium"
              onClick={reload}
            >
              Refresh
            </Button>
          }
        >
          Backup list may be out of date: {error}
        </StatusAlert>
      )}
      saveBar={activeTab === 'settings' ? {
        dirty,
        saving,
        saveDisabled: hasValidationErrors,
        diffItems,
        onSave: handleSave,
        onDiscard: reset,
        saveLabel: 'Save Settings',
      } : undefined}
    >
      {/* Delete backup confirmation dialog */}
      {deleteConfirm && (
        <DestructiveConfirmation
          id="delete-backup"
          title="Delete Backup"
          confirmLabel="Delete Backup"
          busyLabel="Deleting…"
          onClose={() => setDeleteConfirm(null)}
          onConfirm={handleExecuteDelete}
        >
          <p>Permanently delete backup <span className="font-mono text-yellow-400">{deleteConfirm.filename}</span>?</p>
          <p className="mt-2 text-xs text-gray-400">
            Size: <span className="font-mono">{formatBytes(deleteConfirm.sizeBytes || 0)}</span>. This action cannot be undone.
          </p>
        </DestructiveConfirmation>
      )}

      {fundStateRestoreConfirm && (
        <RestoreDialog
          id="fund-state-restore"
          title="Restore Fund State"
          description={`Restore ${fundStateRestoreConfirm.exchange}/${fundStateRestoreConfirm.pair} from snapshot ${fundStateRestoreConfirm.snapshotId}? This fund will stop and stay stopped until you start it. Other running funds on ${fundStateRestoreConfirm.exchange} will pause briefly and restart.`}
          confirmLabel="Restore Fund State"
          maxWidthClassName="max-w-xl"
          busy={fundStateRestoring}
          blocked={fundStateRestoreBlocked}
          blockedWriters={fundStateBlockedBy?.writers}
          stillStopped={fundStateBlockedBy?.stillStopped}
          onClose={cancelFundStateRestore}
          onRestore={handleExecuteFundStateRestore}
        >
          {fundStatePreviewLoading && <LoadingState as="p" message="Loading pre-restore state diff…" />}
          {fundStatePreviewError && !fundStatePreviewLoading && (
            <StatusAlert
              tone="error"
              variant="inline"
              action={
                <Button
                  variant="secondary"
                  size="xs"
                  touchTarget="always"
                  onClick={reloadFundStatePreview}
                >
                  Retry
                </Button>
              }
            >
              Could not load pre-restore state diff: {fundStatePreviewError}.
            </StatusAlert>
          )}
          {/* Mounted with the dialog so the async diff result is announced. Alerts
              announce themselves, so they stay outside to avoid reading twice. */}
          <div aria-live="polite" className="space-y-3">
            <FundStateDiffPreview
              preview={fundStatePreview}
              onRefresh={reloadFundStatePreview}
              refreshing={fundStatePreviewLoading}
              disabled={fundStateRestoring}
            />
            {(fundStateRestoreConfirm.placementIntentsCaptured === false || fundStatePreview?.placementIntentsCaptured === false) && (
              <p className="text-yellow-200">This snapshot did not capture unresolved orders. Check the exchange for open or duplicate orders before restarting.</p>
            )}
          </div>
          {fundStatePreview?.blocked && (
            <StatusAlert tone="error" variant="inline">
              {formatOperatorErrorText(fundStatePreview.blocked.error) || fundStatePreview.blocked.error}
            </StatusAlert>
          )}
        </RestoreDialog>
      )}

      {/* Restore Confirmation (dialog so it is always in view, whatever the scroll position) */}
      {restoreTarget && (
        <RestoreDialog
          id="restore-confirm"
          title="Confirm Restore"
          description={`Stop all engines and replace current data files with ${restoreTarget}? Restart engines manually after the restore.`}
          confirmLabel={compatibility?.legacy ? 'Restore Data Only' : 'Confirm Restore'}
          busy={restoring}
          blocked={restoreBlocked}
          blockedWriters={blockedBy?.writers}
          stillStopped={blockedBy?.stillStopped}
          onClose={cancelRestore}
          onRestore={handleRestore}
        >
          {compatibilityLoading && <LoadingState as="p" message="Checking archive compatibility…" />}
          {compatibilityError && !compatibilityLoading && (
            <StatusAlert
              tone="error"
              variant="inline"
              action={
                <Button
                  variant="secondary"
                  size="xs"
                  touchTarget="always"
                  onClick={reloadCompatibility}
                >
                  Retry
                </Button>
              }
            >
              Could not check archive compatibility: {compatibilityError}.
            </StatusAlert>
          )}
          {/* Mounted with the dialog so the async result is announced. Alerts
              announce themselves, so they stay outside to avoid reading twice. */}
          <div aria-live="polite" className="space-y-2">
            {compatibility?.legacy && <p>This legacy archive restores data files only and keeps the current fund configuration.</p>}
            {compatibility?.compatible && !compatibility.legacy && <p>The archive replaces the fund configuration and portable global settings (backups, aggressiveness presets, UpDown, Arbitrage). This machine keeps its credentials, notifications, and Sentinel settings.</p>}
            {compatibility?.compatible && !compatibility.legacy && Array.isArray(compatibility.funds) && (
              compatibility.funds.length > 0 ? (
                <div>
                  <p>This archive restores {plural(compatibility.funds.length, 'fund')}:</p>
                  <ul className="list-disc pl-5">
                    {compatibility.funds.map(f => <li key={`${f.exchange}/${f.pair}`}>{f.exchange}/{f.pair} · {f.dryRun ? 'dry-run' : 'live'}</li>)}
                  </ul>
                </div>
              ) : (
                <p>This archive carries no configured funds.</p>
              )
            )}
            {compatibility?.droppedFields?.length > 0 && (
              <DroppedFieldsNotice fields={compatibility.droppedFields} />
            )}
            {compatibility?.legacyLayout && <p>Legacy data files will move into the per-fund layout.</p>}
          </div>
          {compatibility && !compatibility.legacy && !compatibility.compatible && (
            <CompatibilityErrorAlert error={compatibility.error} />
          )}
          {removedFunds.length > 0 && (
            <div role="alert" className="text-red-200">
              <p>These funds will be removed from the configuration. Check any live exchange orders before restoring.</p>
              <ul className="list-disc pl-5">
                {removedFunds.map(f => <li key={`${f.exchange}/${f.pair}`}>{f.exchange}/{f.pair}{f.hasStateOnDisk && ' · has state on disk'}</li>)}
              </ul>
            </div>
          )}
          {compatibility?.layoutConflicts?.length > 0 && (
            <LayoutConflictsAlert conflicts={compatibility.layoutConflicts} />
          )}
          {compatibility?.unresolvableLayoutExchanges?.length > 0 && (
            <StatusAlert tone="error" variant="inline">Configure a destination fund before restoring: {compatibility.unresolvableLayoutExchanges.map(formatExchangeName).filter(Boolean).join(', ')}.</StatusAlert>
          )}
        </RestoreDialog>
      )}

      {schedulerFailures.length > 0 && (
        <SchedulerFailuresAlert failures={schedulerFailures} />
      )}

      <WorkspaceTabs
        label="Backup sections"
        idPrefix="backups-tab"
        tabs={workspaceTabs}
        activeTab={activeTab}
        onChange={handleTabChange}
      />

      {/* Fund-State Snapshots Tab */}
      {activeTab === 'snapshots' && (
        <div
          id="backups-tab-panel-snapshots"
          role="tabpanel"
          aria-labelledby="backups-tab-snapshots"
        >
          <Card padding="p-0" className="overflow-hidden">
            <h2 className="sr-only">Fund-State Snapshots</h2>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 sm:px-6 py-3.5 border-b border-gray-700 bg-gray-900/40">
              <div className="flex flex-wrap items-center gap-3">
                <FormSelect
                  id="fund-state-filter"
                  label="Fund"
                  layout="inline"
                  value={selectedFund}
                  onChange={handleFundChange}
                  options={fundFilterOptions}
                  controlClassName="font-mono text-xs"
                />
                {selectedFundParts && (
                  <FundLink
                    to={fundDashboardPath(selectedFundParts.exchange, selectedFundParts.pair)}
                    className="text-xs sm:text-sm text-blue-400 hover:text-blue-300 hover:underline transition-colors"
                  >
                    Back to {fundLabelOf(selectedFundParts.exchange, selectedFundParts.pair)}
                  </FundLink>
                )}
                {renderLockNotice()}
              </div>
              <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
                <Button
                  variant="success"
                  size="xs"
                  className="font-medium"
                  onClick={handleCreateFundStateSnapshot}
                  loading={creatingSnapshot}
                  disabled={backupActionBusy && !creatingSnapshot}
                >
                  {selectedFundParts ? 'Snapshot Fund' : 'Snapshot All Funds'}
                </Button>
                <SegmentedControl
                  label="Group snapshots"
                  value={groupBy}
                  onChange={handleGroupByChange}
                  options={GROUP_BY_OPTIONS}
                  size="xs"
                  className="flex items-center gap-1"
                />
              </div>
            </div>

            {restoredFundBanner && (
              <div
                role="status"
                className="mx-4 sm:mx-6 mt-4 p-3.5 rounded-lg bg-emerald-950/50 border border-emerald-700/60 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <p className="text-sm text-emerald-200">
                    {restoredFundBanner.started ? (
                      <>
                        Started <span className="font-mono font-medium text-emerald-100">{fundLabelOf(restoredFundBanner.exchange, restoredFundBanner.pair)}</span> after restoring <span className="font-mono font-medium text-emerald-100">{restoredFundBanner.snapshotId}</span>.
                      </>
                    ) : (
                      <>
                        Restored <span className="font-mono font-medium text-emerald-100">{fundLabelOf(restoredFundBanner.exchange, restoredFundBanner.pair)}</span> from <span className="font-mono font-medium text-emerald-100">{restoredFundBanner.snapshotId}</span>. The fund is stopped until you start it.
                      </>
                    )}
                  </p>
                  {restoredFundBanner.placementIntentsCaptured === false && !restoredFundBanner.started && (
                    <p className="text-xs text-yellow-200">
                      This snapshot did not capture unresolved orders. Check the exchange for open or duplicate orders before clicking Start Fund.
                    </p>
                  )}
                  {restoredFundBanner.startError && (
                    <p className="text-xs text-red-300">
                      {restoredFundBanner.startError}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {!restoredFundBanner.started && (
                    <Button
                      variant="success"
                      size="xs"
                      className="font-medium"
                      onClick={handleStartRestoredFund}
                      loading={startingRestoredFund}
                      disabled={backupActionBusy && !startingRestoredFund}
                    >
                      Start Fund
                    </Button>
                  )}
                  <FundLink
                    to={fundDashboardPath(restoredFundBanner.exchange, restoredFundBanner.pair)}
                    className="min-h-11 min-w-11 md:min-h-0 md:min-w-0 inline-flex items-center justify-center rounded-sm px-3 py-1.5 text-xs font-medium bg-gray-800 hover:bg-gray-700 border border-gray-600 text-gray-200 transition-colors"
                  >
                    Open Fund Dashboard
                  </FundLink>
                  <Button
                    variant="quiet-muted"
                    size="xs"
                    onClick={() => {
                      restoredBannerGenerationRef.current += 1
                      setRestoredFundBanner(null)
                    }}
                    aria-label="Dismiss restore banner"
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            )}

            {fundStateBackups.length > 0 && hasManifestOnlySnapshots && (
              <div className="px-4 sm:px-6 py-2 text-xs text-gray-400 border-b border-gray-700/60 bg-gray-900/20">
                Listed from snapshot manifests. Accounting payloads are verified when you open Restore.
              </div>
            )}

            {fundStateBackups.length === 0 ? (
              <div className="px-4 sm:px-6 py-6 flex flex-wrap items-center justify-between gap-3">
                <p className="text-gray-400 text-sm">
                  No fund-state snapshots yet.{' '}
                  {savedConfig.enabled
                    ? 'The first one is created within a few minutes, or you can capture one now.'
                    : 'Capture one now or turn on Scheduled Backups in Settings.'}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="success"
                    size="xs"
                    className="font-medium"
                    onClick={handleCreateFundStateSnapshot}
                    loading={creatingSnapshot}
                    disabled={backupActionBusy && !creatingSnapshot}
                  >
                    Snapshot Now
                  </Button>
                  {!savedConfig.enabled && (
                    <Button
                      variant="secondary"
                      size="xs"
                      className="font-medium"
                      onClick={() => handleTabChange('settings')}
                    >
                      Backup Settings
                    </Button>
                  )}
                </div>
              </div>
            ) : activeSnapshotRows.length === 0 ? (
              <div className="px-4 sm:px-6 py-6 flex flex-wrap items-center justify-between gap-3">
                <p className="text-gray-400 text-sm">
                  No fund-state snapshots found for <span className="font-mono text-gray-200">{selectedFund}</span>.
                </p>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    // This button unmounts with the empty state.
                    document.getElementById('fund-state-filter')?.focus()
                    handleFundChange('')
                  }}
                >
                  Show all funds
                </Button>
              </div>
            ) : (
              <>
                <div className="divide-y divide-gray-700/80">
                  {groupBy === 'time'
                    ? visibleSnapshotRows.map(snapshot => {
                      const isInvalid = snapshot.verificationStatus === 'invalid'
                      return (
                        <CollapsibleSection
                          key={snapshot.snapshotId}
                          as="button"
                          defaultOpen={false}
                          className=""
                          summaryClassName="min-h-11 px-4 sm:px-6 py-3 text-sm hover:bg-gray-700/40"
                          contentClassName="px-4 sm:px-6 pb-3.5 pt-2 bg-gray-900/40 border-t border-gray-700/50 space-y-2"
                          badge={<SnapshotVerificationBadge status={snapshot.verificationStatus} />}
                          title={(
                            <span className="font-mono text-xs sm:text-sm text-gray-200 break-all">
                              {snapshot.snapshotId}
                              <span className="text-gray-400 font-normal">
                                {' · '}{formatDateTime(snapshot.createdAt, 'local')}
                                {' · '}{formatBytes(snapshot.sizeBytes)}{selectedFund ? ' (whole snapshot)' : ''}
                                {' · '}{plural(snapshot.totalFiles, 'file')}
                                {' · '}{selectedFund ? plural(snapshot.funds.length, 'matching fund') : plural(snapshot.funds.length, 'fund')}
                              </span>
                            </span>
                          )}
                        >
                          {isInvalid && (
                            <StatusAlert tone="error" variant="inline" size="compact">
                              Snapshot failed payload verification and cannot be restored.
                              {snapshot.verificationError ? ` ${formatOperatorErrorText(snapshot.verificationError) || snapshot.verificationError}` : ''}
                            </StatusAlert>
                          )}
                          {snapshot.funds.map(fund => (
                            <div
                              key={`${snapshot.snapshotId}:${fund.exchange}:${fund.pair}`}
                              className={`flex flex-wrap items-center justify-between gap-3 py-2 px-3 rounded-lg border text-xs ${isInvalid ? 'bg-red-950/20 border-red-700/60' : 'bg-gray-900/80 border-gray-700/70'}`}
                            >
                              <div className="flex flex-wrap items-center gap-2 font-mono text-gray-300">
                                <FundLink
                                  to={fundDashboardPath(fund.exchange, fund.pair)}
                                  className="text-blue-400 hover:text-blue-300 hover:underline"
                                >
                                  {fundLabelOf(fund.exchange, fund.pair)}
                                </FundLink>
                                <span className="text-gray-400">{plural(fund.files.length, 'file')}</span>
                              </div>
                              <Button
                                variant={isInvalid ? 'secondary' : 'warning'}
                                size="compact"
                                className="font-medium"
                                onClick={() => handleRestoreFundState(snapshot.snapshotId, fund.exchange, fund.pair, snapshot.placementIntentsCaptured)}
                                disabled={backupActionBusy}
                                aria-label={isInvalid
                                  ? fundInspectInvalidLabel(fund.exchange, fund.pair, snapshot.snapshotId)
                                  : fundRestoreLabel(fund.exchange, fund.pair, snapshot.snapshotId)}
                              >
                                {isInvalid ? 'Inspect Snapshot' : 'Restore Fund State'}
                              </Button>
                            </div>
                          ))}
                        </CollapsibleSection>
                      )
                    })
                    : visibleSnapshotRows.map(group => {
                      const groupInvalidCount = group.entries.filter(entry => entry.verificationStatus === 'invalid').length
                      const groupHasManifestOnly = group.entries.some(entry => entry.verificationStatus === 'manifest-only')
                      const groupBadge = groupInvalidCount > 0
                        ? (
                          <StatusBadge tone="closed" appearance="soft" size="compact">
                            {plural(groupInvalidCount, 'invalid')}
                          </StatusBadge>
                        )
                        : groupHasManifestOnly
                          ? <SnapshotVerificationBadge status="manifest-only" />
                          : null
                      return (
                        <CollapsibleSection
                          key={`fund:${group.key}`}
                          as="button"
                          defaultOpen={false}
                          className=""
                          summaryClassName="min-h-11 px-4 sm:px-6 py-3 text-sm hover:bg-gray-700/40"
                          contentClassName="px-4 sm:px-6 pb-3.5 pt-2 bg-gray-900/40 border-t border-gray-700/50 space-y-2"
                          leading={(
                            <FundLink
                              to={fundDashboardPath(group.exchange, group.pair)}
                              className="font-mono text-xs sm:text-sm text-blue-400 hover:text-blue-300 hover:underline"
                            >
                              {fundLabelOf(group.exchange, group.pair)}
                            </FundLink>
                          )}
                          toggleLabel={`${fundLabelOf(group.exchange, group.pair)} · ${plural(group.entries.length, 'snapshot')} · ${plural(group.totalFiles, 'file')}`}
                          badge={groupBadge}
                          title={(
                            <span className="font-mono text-xs sm:text-sm text-gray-400 font-normal break-all">
                              {'· '}{plural(group.entries.length, 'snapshot')}
                              {' · '}{plural(group.totalFiles, 'file')}
                            </span>
                          )}
                        >
                          {group.entries.map(entry => {
                            const isInvalid = entry.verificationStatus === 'invalid'
                            return (
                              <div
                                key={`${group.key}:${entry.snapshotId}`}
                                className={`flex flex-wrap items-center justify-between gap-3 py-2 px-3 rounded-lg border text-xs ${isInvalid ? 'bg-red-950/20 border-red-700/60' : 'bg-gray-900/80 border-gray-700/70'}`}
                              >
                                <div className="min-w-0 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono text-gray-300">
                                      {entry.snapshotId}
                                      <span className="text-gray-400">
                                        {' · '}{formatDateTime(entry.createdAt, 'local')}
                                        {' · '}{plural(entry.fileCount, 'file')}
                                        {' · '}{formatBytes(entry.snapshotSizeBytes)} (whole snapshot)
                                      </span>
                                    </span>
                                    <SnapshotVerificationBadge status={entry.verificationStatus} />
                                  </div>
                                  {isInvalid && (
                                    <p className="text-red-300">
                                      Snapshot failed payload verification and cannot be restored.
                                      {entry.verificationError ? ` ${formatOperatorErrorText(entry.verificationError) || entry.verificationError}` : ''}
                                    </p>
                                  )}
                                </div>
                                <Button
                                  variant={isInvalid ? 'secondary' : 'warning'}
                                  size="compact"
                                  className="font-medium"
                                  onClick={() => handleRestoreFundState(entry.snapshotId, group.exchange, group.pair, entry.placementIntentsCaptured)}
                                  disabled={backupActionBusy}
                                  aria-label={isInvalid
                                    ? fundInspectInvalidLabel(group.exchange, group.pair, entry.snapshotId)
                                    : fundRestoreLabel(group.exchange, group.pair, entry.snapshotId)}
                                >
                                  {isInvalid ? 'Inspect Snapshot' : 'Restore Fund State'}
                                </Button>
                              </div>
                            )
                          })}
                        </CollapsibleSection>
                      )
                    })}
                </div>
                <TablePaginationNav
                  caption="Fund-state snapshots"
                  page={safeSnapshotPage}
                  setPage={setSnapshotPage}
                  pageCount={snapshotPageCount}
                  from={snapshotFrom}
                  visibleLength={visibleSnapshotRows.length}
                  total={activeSnapshotRows.length}
                  showPageCount
                  className="justify-between px-4 sm:px-6 py-3 mt-0 border-t border-gray-700 bg-gray-900/40"
                />
              </>
            )}
          </Card>
        </div>
      )}

      {/* Full Archives Tab */}
      {activeTab === 'archives' && (
        <div
          id="backups-tab-panel-archives"
          role="tabpanel"
          aria-labelledby="backups-tab-archives"
        >
          <Card padding="p-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
              <h2 ref={archivesHeadingRef} tabIndex={-1} className="text-lg font-semibold">Full Archives ({backups.length})</h2>
              {renderLockNotice()}
            </div>
            {backups.length === 0 ? (
              <p className="text-gray-400 text-sm">
                {savedConfig && !savedConfig.enabled
                  ? 'No backups yet. Create one manually or turn on Scheduled Backups in Settings.'
                  : 'No backups yet. Create one manually or wait for the scheduled backup.'}
              </p>
            ) : (
              <div ref={archiveListRef} className="space-y-2">
                {backups.map(backup => (
                  <div key={backup.filename} className="flex items-center justify-between p-3 bg-gray-700/50 rounded-lg">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-mono text-gray-200 truncate">{backup.filename}</div>
                      <div className="text-xs text-gray-400 mt-0.5">
                        {formatDateTime(backup.createdAt, 'local')} &middot; {formatBytes(backup.sizeBytes)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 ml-4 shrink-0">
                      <Button
                        variant="warning"
                        size="xs"
                        className="font-medium"
                        onClick={() => { if (!isLocked(BACKUP_MUTATION_LOCK)) setRestoreTarget(backup.filename) }}
                        disabled={backupActionBusy}
                        aria-label={`Restore ${backup.filename}`}
                        data-archive-restore
                      >
                        Restore
                      </Button>
                      <Button
                        variant="destructive"
                        size="xs"
                        className="font-medium"
                        onClick={() => handleDelete(backup.filename)}
                        loading={deleting === backup.filename}
                        disabled={backupActionBusy || Boolean(deleteConfirm && deleteConfirm.filename === backup.filename)}
                        aria-label={`Delete ${backup.filename}`}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Settings Tab (kept mounted with hidden + inert so unsaved drafts survive tab switches) */}
      <div
        id="backups-tab-panel-settings"
        role="tabpanel"
        aria-labelledby="backups-tab-settings"
        hidden={activeTab !== 'settings'}
        inert={activeTab !== 'settings'}
      >
        <Card padding="p-6" border={dirty ? 'border-amber-500/60' : 'border-gray-700'}>
          <div className="flex flex-wrap items-center gap-2 mb-4">
            <h2 className="text-xl font-semibold">Backup Settings</h2>
            {dirty && (
              <StatusBadge tone="warning" appearance="soft" size="pill">
                Modified
              </StatusBadge>
            )}
          </div>

          <fieldset disabled={saving} className="min-w-0">
            {/* Enable toggle */}
            <div className="flex items-center gap-3 mb-4">
              <ToggleSwitch
                name="backup-enabled"
                label="Enable Scheduled Backups"
                checked={config.enabled}
                onChange={next => setField('enabled', next)}
                hint="Also turns the fund-state snapshots on or off."
              />
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <FormSelect
                  id="backup-interval"
                  label="Backup Interval"
                  density="standard"
                  value={config.intervalMs}
                  onChange={value => setField('intervalMs', parseInt(value))}
                  options={INTERVAL_OPTIONS}
                />
                <FormSelect
                  id="fund-state-interval"
                  label="Fund-State Snapshot Interval"
                  density="standard"
                  value={config.fundStateIntervalMs}
                  onChange={value => setField('fundStateIntervalMs', parseInt(value))}
                  options={FUND_STATE_INTERVAL_OPTIONS}
                  hint="Small recovery copies of each fund's fills, position, and manual trades"
                />
                <FormInput
                  id="backup-max-count"
                  label="Max Backups"
                  density="standard"
                  type="number"
                  value={config.maxBackups}
                  error={validationErrors.maxBackups}
                  onChange={value => setField('maxBackups', value)}
                  min={MAX_BACKUPS.min}
                  max={MAX_BACKUPS.max}
                  hint="Oldest backups are pruned automatically"
                />
                <FormInput
                  id="fund-state-max-count"
                  label="Fund-State Snapshots"
                  density="standard"
                  type="number"
                  value={config.fundStateMaxBackups}
                  error={validationErrors.fundStateMaxBackups}
                  onChange={value => setField('fundStateMaxBackups', value)}
                  min={MAX_FUND_STATE_BACKUPS.min}
                  max={MAX_FUND_STATE_BACKUPS.max}
                  hint={fundStateRetentionHint(config.fundStateIntervalMs)}
                />
              </div>

              {/* Include price cache */}
              <FormCheckbox
                label={
                  <>
                    Include price cache files{' '}
                    <span className="text-xs text-gray-400">(~45MB per exchange, can be regenerated)</span>
                  </>
                }
                checked={config.includePriceCache}
                onChange={checked => setField('includePriceCache', checked)}
              />
            </div>

          </fieldset>
        </Card>
      </div>
    </SettingsPageLayout>
  )
}

export default BackupRestore
