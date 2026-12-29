import { useOwnedResource } from '../hooks/useOwnedResource'
import { useMutationLocks } from '../hooks/useMutationLocks'
import RetryBanner from './ui/RetryBanner'
import StatusAlert from './ui/StatusAlert'
import StatusBadge from './ui/StatusBadge'
import LoadingState from './ui/LoadingState'
import Card from './ui/Card'
import SettingsPageLayout from './ui/SettingsPageLayout'
import { FormCheckbox, FormInput, FormSelect } from './ui/FormControls'
import { useDraftConfig } from '../hooks/useDraftConfig'
import { useState, useRef, useId } from 'react'
import { formatBytes, formatDateTime } from '../utils/format.mjs'
import { plural } from '../utils/plural.mjs'
import { apiGet, apiPost, apiPut, apiDelete, describeMutationFailure } from '../utils/apiClient'
import { formatExchangeName } from './exchangeStyles'
import { formatOperatorErrorText, formatOperatorReason } from '../utils/formatOperatorError.mjs'
import ConfirmDialog from './ui/ConfirmDialog'
import DestructiveConfirmation from './ui/DestructiveConfirmation'
import Button from './ui/Button'
import ToggleSwitch from './ui/ToggleSwitch'
import { useNotify, useToast } from './useToast'
import { backup as backupSection } from '../../../shared/settings-sections.mjs'
import { validateFields } from '../utils/formValidation.mjs'

const BACKUP_MUTATION_LOCK = 'backup-mutation'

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
    : { ...result, error: `Failed to load backups (HTTP ${result.status})` }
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

function SchedulerFailuresAlert({ failures }) {
  const [showDetails, setShowDetails] = useState(false)
  const detailsId = useId()
  const rows = failures.map(([kind, { lastFailure, consecutiveFailures }]) => {
    const rawError = lastFailure?.error || ''
    const formattedError = formatOperatorErrorText(rawError) || rawError
    const hasTechnicalDetail = Boolean(rawError && formattedError !== rawError)
    return { kind, lastFailure, consecutiveFailures, rawError, formattedError, hasTechnicalDetail }
  })
  const technicalRows = rows.filter(row => row.hasTechnicalDetail)

  return (
    <StatusAlert
      tone="error"
      action={technicalRows.length > 0 && (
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
      )}
    >
      <p className="font-medium">Scheduled backups are failing</p>
      <ul className="mt-2 list-disc pl-5 text-sm break-words">
        {rows.map(({ kind, lastFailure, consecutiveFailures, formattedError }) => (
          <li key={kind}>
            {SCHEDULED_BACKUP_LABELS.get(kind) ?? kind}: {plural(consecutiveFailures, 'consecutive failure')}, last at{' '}
            {formatDateTime(lastFailure.at, 'local')} — {formattedError}
          </li>
        ))}
      </ul>
      {technicalRows.length > 0 && showDetails && (
        <div
          id={detailsId}
          className="mt-2 rounded border border-red-800/60 bg-gray-950/60 px-3 py-2 font-mono text-xs text-red-200 space-y-1 break-words"
        >
          {technicalRows.map(({ kind, rawError, consecutiveFailures }) => (
            <div key={kind}>
              {rawError} · attempt {consecutiveFailures}
            </div>
          ))}
        </div>
      )}
    </StatusAlert>
  )
}

function RestoreDialog({ blockedWriters, busy, blocked = false, onRestore, children, confirmLabel, ...props }) {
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
        <Button variant="destructive" touchTarget="always" disabled={busy || blocked} onClick={() => onRestore(true)}>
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
  const backups = data?.backups || []
  const fundStateBackups = data?.fundStateBackups || []
  const savedConfig = data ? data.config || {} : null
  // Kinds whose latest scheduled run failed; the server clears each on its next success.
  const schedulerFailures = Object.entries(data?.schedulerStatus ?? {}).filter(([, status]) => status?.lastFailure)
  const [creating, setCreating] = useState(false)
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
    : creating
      ? 'Backup in progress — backup actions are temporarily locked'
      : deleting
        ? 'Deletion in progress — backup actions are temporarily locked'
        : null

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

  const { draft: config, setField, dirty, saving, reset, submit } = useDraftConfig({ saved: savedConfig, save: saveConfig })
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

  const runRestore = ({ url, body, setBusy, setBlocked, setTarget, fallback, extra, isErrorTone, formatError, reloadAlways = false }) =>
    runLocked(BACKUP_MUTATION_LOCK, async () => {
      setBusy(true)
      let blocked = null
      try {
        const result = await apiPost(url, body)
        const data = result.data || {}
        if (result.ok && data.success) {
          const tone = data.forced || data.warnings?.length || isErrorTone?.(data) ? 'error' : 'success'
          notify(tone, formatRestoreToast(data, fallback(data), extra?.(data)))
          if (!reloadAlways) reload()
        } else if (result.status === 409 && data.code === 'writers-not-quiesced') {
          // Nothing was written. Keep the dialog open and surface the blocking writers inline.
          blocked = data.unconfirmed || []
        } else {
          notify('error', formatError(result, data))
        }
      } finally {
        setBusy(false)
        setBlocked(blocked)
        if (!blocked) setTarget(null)
      }
      if (reloadAlways) reload()
    })

  const handleRestoreFundState = (snapshotId, exchange, pair, placementIntentsCaptured) => {
    if (isLocked(BACKUP_MUTATION_LOCK)) return
    setFundStateRestoreConfirm({ snapshotId, exchange, pair, placementIntentsCaptured })
  }

  const handleExecuteFundStateRestore = (force) => {
    if (!fundStateRestoreConfirm) return
    const { snapshotId, exchange, pair, placementIntentsCaptured } = fundStateRestoreConfirm
    return runRestore({
      url: `/api/backups/fund-state/${encodeURIComponent(snapshotId)}/${encodeURIComponent(exchange)}/${encodeURIComponent(pair)}/restore`,
      body: { force, ...(placementIntentsCaptured === false ? { acceptMissingPlacementIntents: true } : {}) },
      setBusy: setFundStateRestoring,
      setBlocked: setFundStateBlockedBy,
      setTarget: setFundStateRestoreConfirm,
      isErrorTone: data => data.restartFailed?.length,
      fallback: data => `Restored ${plural(data.filesRestored, 'file')} for ${exchange}/${pair}`,
      formatError: (result, data) => data.error || describeMutationFailure(result, 'Fund-state restore failed'),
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
    return runLocked(BACKUP_MUTATION_LOCK, async () => {
      setDeleting(filename)
      try {
        const result = await apiDelete(`/api/backups/${filename}`, { allowEmpty: true })
        if (!result.ok) {
          throw new Error(`Could not delete ${filename}: ${result.data?.error || (result.status ? `HTTP ${result.status}` : describeMutationFailure(result))}`)
        }
        notify('success', `Deleted ${filename}`)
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
      formatError: (result, data) => {
        if (data.code === 'fund-removal-unacknowledged') {
          // Nothing was written. Surfaces if the removal set changed server-side
          // since the preflight ran. Reopening the dialog loads the new list.
          return data.error || 'The list of funds to remove changed. Reopen the restore dialog to review it.'
        }
        if (data.code === 'restore-incomplete-recovery') {
          // The application failed AND could not be rolled back: data/ is a mix of
          // archive-era and current-era files. Say so plainly — the recovery
          // artifacts are retained and every startup retries the rollback (#431).
          return `${data.error || 'Restore failed and could not be rolled back.'} Do NOT start engines: restart the gateway to retry the rollback, and keep the retained recovery files until it succeeds.`
        }
        return `Restore failed: ${describeMutationFailure(result)}`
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

  return (
    <SettingsPageLayout
      title="Backups"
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
      saveBar={{
        dirty,
        saving,
        saveDisabled: hasValidationErrors,
        onSave: handleSave,
        onDiscard: reset,
        saveLabel: 'Save Settings',
      }}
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
          busy={fundStateRestoring}
          blockedWriters={fundStateBlockedBy}
          onClose={cancelFundStateRestore}
          onRestore={handleExecuteFundStateRestore}
        >
          {fundStateRestoreConfirm.placementIntentsCaptured === false && (
            <p className="text-yellow-200">This snapshot did not capture unresolved orders. Check the exchange for open or duplicate orders before restarting.</p>
          )}
        </RestoreDialog>
      )}

      {schedulerFailures.length > 0 && (
        <SchedulerFailuresAlert failures={schedulerFailures} />
      )}

      <Card padding="p-6">
        <h2 className="text-xl font-semibold mb-4">Backup Settings</h2>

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

      {/* Manual Backup */}
      <Card padding="p-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">Manual Backup</h2>
            <p className="text-sm text-gray-400 mt-1">Create a backup of all trading data right now</p>
          </div>
          <Button variant="success" className="font-medium" onClick={handleCreateBackup} loading={creating} disabled={backupActionBusy && !creating}>
            Create Backup Now
          </Button>
        </div>
      </Card>

      {/* Hourly Fund-State Recovery */}
      <Card padding="p-6">
        <h2 className="text-lg font-semibold mb-1">Fund-State Recovery Points ({fundStateBackups.length})</h2>
        <p className="text-sm text-gray-400 mb-4">Small rolling snapshots protect fills and position state even when a fund directory is lost.</p>
        {fundStateBackups.length === 0 ? (
          <p className="text-gray-400 text-sm">
            No fund-state snapshots yet.{' '}
            {savedConfig.enabled
              ? 'The first one is created within a few minutes.'
              : 'Turn on Scheduled Backups to create them.'}
          </p>
        ) : (
          <div className="space-y-3">
            {fundStateBackups.map(snapshot => (
              <div key={snapshot.snapshotId} className="p-3 bg-gray-700/50 rounded-lg">
                <div className="flex items-center justify-between gap-3 mb-2">
                  <div>
                    <div className="text-sm font-mono text-gray-200">{snapshot.snapshotId}</div>
                    <div className="text-xs text-gray-400 mt-0.5">{formatDateTime(snapshot.createdAt, 'local')} &middot; {formatBytes(snapshot.sizeBytes)}</div>
                  </div>
                  <span className="text-xs text-gray-400">{plural(snapshot.funds.length, "fund")}</span>
                </div>
                <div className="space-y-1">
                  {snapshot.funds.map(fund => (
                    <div key={`${snapshot.snapshotId}:${fund.exchange}:${fund.pair}`} className="flex items-center justify-between gap-3 text-xs">
                      <span className="font-mono text-gray-300">{fund.exchange} &middot; {fund.pair} &middot; {plural(fund.files.length, "file")}</span>
                      <Button
                        variant="warning"
                        size="compact"
                        className="font-medium"
                        onClick={() => handleRestoreFundState(snapshot.snapshotId, fund.exchange, fund.pair, snapshot.placementIntentsCaptured)}
                        disabled={backupActionBusy}
                      >
                        Restore Fund State
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {/* Restore Confirmation (dialog so it is always in view, whatever the scroll position) */}
      {restoreTarget && (
        <RestoreDialog
          id="restore-confirm"
          title="Confirm Restore"
          description={`Stop all engines and replace current data files with ${restoreTarget}? Restart engines manually after the restore.`}
          confirmLabel={compatibility?.legacy ? 'Restore Data Only' : 'Confirm Restore'}
          busy={restoring}
          blocked={restoreBlocked}
          blockedWriters={blockedBy}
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
          {compatibility?.legacy && <p>This legacy archive restores data files only and keeps the current fund configuration.</p>}
          {compatibility?.compatible && <p>The archive replaces the fund configuration. This machine keeps its credentials.</p>}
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
          {compatibility && !compatibility.legacy && !compatibility.compatible && (
            <StatusAlert tone="error" variant="inline">Archive configuration cannot be applied. {compatibility.error}</StatusAlert>
          )}
          {removedFunds.length > 0 && (
            <div className="text-red-200">
              <p>These funds will be removed from the configuration. Check any live exchange orders before restoring.</p>
              <ul className="list-disc pl-5">
                {removedFunds.map(f => <li key={`${f.exchange}/${f.pair}`}>{f.exchange}/{f.pair}{f.hasStateOnDisk && ' · has state on disk'}</li>)}
              </ul>
            </div>
          )}
          {compatibility?.droppedFields?.length > 0 && <p>Settings from a newer build will be skipped: {compatibility.droppedFields.join(', ')}.</p>}
          {compatibility?.legacyLayout && <p>Legacy data files will move into the per-fund layout.</p>}
          {compatibility?.layoutConflicts?.length > 0 && (
            <StatusAlert tone="error" variant="inline">Resolve conflicting archive copies before restoring: {compatibility.layoutConflicts.map(c => `${c.artifact} (vs ${c.existing})`).join(', ')}.</StatusAlert>
          )}
          {compatibility?.unresolvableLayoutExchanges?.length > 0 && (
            <StatusAlert tone="error" variant="inline">Configure a destination fund before restoring: {compatibility.unresolvableLayoutExchanges.join(', ')}.</StatusAlert>
          )}
        </RestoreDialog>
      )}

      {/* Backups List */}
      <Card padding="p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
          <h2 className="text-lg font-semibold">Backups ({backups.length})</h2>
          {lockNotice && (
            <StatusBadge
              tone="warning"
              appearance="soft"
              role="status"
              icon={LOCK_ICON}
              className="px-3 py-1.5 rounded-lg gap-2 self-start sm:self-auto font-medium"
            >
              {lockNotice}
            </StatusBadge>
          )}
        </div>
        {backups.length === 0 ? (
          <p className="text-gray-400 text-sm">No backups yet. Create one manually or wait for the scheduled backup.</p>
        ) : (
          <div className="space-y-2">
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
                  >
                    Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </SettingsPageLayout>
  )
}

export default BackupRestore
