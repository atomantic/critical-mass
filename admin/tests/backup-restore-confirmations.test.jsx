import { beforeEach, expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import BackupRestore from '../src/components/BackupRestore'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { formatDateTime } from '../src/utils/format.mjs'


const FILENAME = 'backup-2026-10-20.zip'
const FUND_PATH = '/api/backups/fund-state/snap-1/coinbase/ETH-USDC/restore'
const FUND_PREVIEW_PATH = '/api/backups/fund-state/snap-1/coinbase/ETH-USDC/preview'
const ROW_FUND_RESTORE = 'Restore fund state for coinbase/ETH-USDC from snap-1'
const ROW_RESTORE = `Restore ${FILENAME}`
const ROW_DELETE = `Delete ${FILENAME}`
const DEFAULT_FUND_PREVIEW = {
  success: true,
  snapshotId: 'snap-1',
  exchange: 'coinbase',
  pair: 'ETH-USDC',
  inspectedAt: '2027-01-01T01:55:00.000Z',
  restorable: true,
  blocked: null,
  placementIntentsCaptured: true,
  warnings: [],
  live: {
    fillCount: 412,
    newestFillAt: Date.UTC(2027, 0, 1, 1, 54),
    regimeMode: 'HARVEST',
    regimeAvailable: true,
    manualTradeCount: 2,
    manualTradeActiveCount: 2,
    placementIntentCount: 1,
    unavailableFiles: [],
  },
  snapshot: {
    fillCount: 409,
    newestFillAt: Date.UTC(2027, 0, 1, 0, 48),
    regimeMode: 'HARVEST',
    regimeAvailable: true,
    manualTradeCount: 2,
    manualTradeActiveCount: 2,
    placementIntentCount: 0,
    unavailableFiles: [],
  },
  diff: {
    totalFillsDelta: -3,
    fillsRolledBack: 3,
    fillsRestored: 0,
    newestFillAtLive: Date.UTC(2027, 0, 1, 1, 54),
    newestFillAtSnapshot: Date.UTC(2027, 0, 1, 0, 48),
    regimeModeChanged: false,
    manualTradeDelta: 0,
    placementIntentsAfterMerge: 1,
  },
  files: [
    { filename: 'fill-ledger.json', action: 'replace' },
    { filename: 'regime-state.json', action: 'replace' },
    { filename: 'manual-trades.json', action: 'unchanged' },
    { filename: 'placement-intents.json', action: 'unchanged', mergeUnion: true },
  ],
}
const listing = {
  config: { enabled: true, intervalMs: 24 * 60 * 60 * 1000 },
  backups: [{ filename: FILENAME, sizeBytes: 2048, createdAt: '2026-10-20T00:00:00Z' }],
  fundStateBackups: [{
    snapshotId: 'snap-1',
    sizeBytes: 512,
    createdAt: '2026-10-20T00:00:00Z',
    funds: [{ exchange: 'coinbase', pair: 'ETH-USDC', files: ['a.json'] }],
  }],
}

let writes, writeResponse, compatibility, fundPreview, schedulerStatus
const json = (status, body) => jsonReply(body, status)

beforeEach(() => {
  writes = []
  writeResponse = () => json(200, { success: true })
  compatibility = { success: true, compatible: true, legacy: false }
  fundPreview = () => json(200, DEFAULT_FUND_PREVIEW)
  schedulerStatus = undefined
  mockApi([
    'DELETE /api/backups/backup-2026-10-20.zip',
    'GET /api/backups',
    'GET /api/backups/backup-2026-10-20.zip/compatibility',
    `GET ${FUND_PREVIEW_PATH}`,
    'POST /api/backups',
    'POST /api/backups/backup-2026-10-20.zip/restore',
    'POST /api/backups/fund-state',
    'POST /api/backups/fund-state/snap-1/coinbase/ETH-USDC/restore',
  ], async (url, options = {}) => {
    if (options.method === 'DELETE' || options.method === 'POST') {
      writes.push({ url, method: options.method, body: options.body })
      return writeResponse(url, options)
    }
    if (String(url).endsWith('/compatibility')) return json(200, compatibility)
    if (String(url).endsWith('/preview')) return fundPreview(url, options)
    return json(200, { ...listing, schedulerStatus })
  })
})

function escape() {
  const dialog = screen.getByRole('dialog')
  const event = new Event('cancel', { cancelable: true })
  if (dialog.dispatchEvent(event)) dialog.close()
}

async function openArchivesTab() {
  fireEvent.click(await screen.findByRole('tab', { name: /Full Archives/ }))
}

async function expandSnapshot(snapshotId = 'snap-1') {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(snapshotId) }))
}

it('Delete only opens the confirm dialog; Cancel and Escape send no request; Confirm sends exactly one DELETE', async () => {
  render(<BackupRestore />)
  await openArchivesTab()
  const trigger = await screen.findByRole('button', { name: ROW_DELETE })
  fireEvent.click(trigger)
  expect(screen.getByRole('heading', { name: 'Delete Backup' })).toBeTruthy()
  expect(within(screen.getByRole('dialog')).getByText(FILENAME)).toBeTruthy()
  expect(writes).toHaveLength(0)

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(trigger)
  act(() => { escape() })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(writes).toHaveLength(0)

  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name: 'Delete Backup' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes).toEqual([{ url: `/api/backups/${FILENAME}`, method: 'DELETE', body: undefined }])
  expect(await screen.findByText(`Deleted ${FILENAME}`)).toBeTruthy()
})

it('a failed delete reports the server error and sends no second request', async () => {
  writeResponse = () => json(500, { error: 'disk busy' })
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_DELETE }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete Backup' }))
  expect(await screen.findByText(`Could not delete ${FILENAME}: disk busy. The request may have been applied; refresh status before retrying.`)).toBeTruthy()
  expect(writes).toHaveLength(1)
})

it('a failed delete keeps focus on Delete Backup, and Cancel returns it to the row', async () => {
  writeResponse = () => json(500, { error: 'disk busy' })
  render(<BackupRestore />)
  await openArchivesTab()
  const trigger = await screen.findByRole('button', { name: ROW_DELETE })
  trigger.focus()
  fireEvent.click(trigger)
  const confirm = screen.getByRole('button', { name: 'Delete Backup' })
  confirm.focus()
  fireEvent.click(confirm)
  await within(screen.getByRole('dialog')).findByRole('alert')
  expect(document.activeElement).toBe(confirm)

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(document.activeElement).toBe(trigger)
})

it.each([
  ['a middle archive: the one that took its place', ['a.zip', 'b.zip', 'c.zip'], 'b.zip', 'Restore c.zip'],
  ['the last archive: the one before it', ['a.zip', 'b.zip'], 'b.zip', 'Restore a.zip'],
  ['the only archive: the list heading', ['a.zip'], 'a.zip', null],
])('focus after deleting %s', async (_name, filenames, deleted, expected) => {
  let backups = filenames.map(filename => ({ filename, sizeBytes: 1, createdAt: '2026-10-20T00:00:00Z' }))
  mockApi(['GET /api/backups', `DELETE /api/backups/${deleted}`], async (url, options = {}) => {
    if (options.method !== 'DELETE') return json(200, { ...listing, backups })
    backups = backups.filter(backup => backup.filename !== deleted)
    return json(200, { success: true })
  })
  render(<BackupRestore />)
  await openArchivesTab()
  const trigger = await screen.findByRole('button', { name: `Delete ${deleted}` })
  trigger.focus()
  fireEvent.click(trigger)
  const confirm = screen.getByRole('button', { name: 'Delete Backup' })
  confirm.focus()
  await act(async () => { fireEvent.click(confirm) })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  const target = expected
    ? screen.getByRole('button', { name: expected })
    : screen.getByRole('heading', { name: 'Full Archives (0)' })
  expect(document.activeElement).toBe(target)
})

it('Restore Fund State only opens the confirm dialog; Cancel sends nothing; Confirm posts once without force', async () => {
  render(<BackupRestore />)
  await expandSnapshot()
  const trigger = await screen.findByRole('button', { name: ROW_FUND_RESTORE })
  fireEvent.click(trigger)
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getByText(/Restore coinbase\/ETH-USDC from snapshot snap-1/)).toBeTruthy()
  expect(within(dialog).getByText(/stay stopped until you start it/)).toBeTruthy()
  expect(within(dialog).getByText(/Other running funds on coinbase will pause briefly and restart/)).toBeTruthy()
  expect(writes).toHaveLength(0)

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(writes).toHaveLength(0)

  fireEvent.click(trigger)
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ url: FUND_PATH, method: 'POST' })
  expect(JSON.parse(writes[0].body)).toEqual({ force: false })
})

it('shows which sibling needs a manual restart after a successful fund restore', async () => {
  const message = 'coinbase/ETH-USDC remains stopped. Restart coinbase BTC-USDC from the dashboard.'
  writeResponse = () => json(200, {
    success: true, message, restartedEngines: [], restartFailed: [{ fund: 'coinbase BTC-USDC', error: 'start timed out' }],
  })
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))
  expect(await screen.findByText(message)).toBeTruthy()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('fund-state restore blocked by unquiesced writers keeps the dialog open, lists the writers, and offers an explicit force action', async () => {
  writeResponse = (url, options) => JSON.parse(options.body).force
    ? json(200, { success: true, forced: true, unconfirmed: [{ exchange: 'coinbase', reason: 'ipc-timeout' }], message: 'Forced restore done' })
    : json(409, { code: 'writers-not-quiesced', error: 'writers still running', unconfirmed: [{ exchange: 'coinbase', reason: 'ipc-timeout' }] })
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))

  expect(await screen.findByText(/Coinbase · did not respond in time/)).toBeTruthy()
  expect(screen.queryByText(/ipc-timeout/)).toBeNull()
  const dialog = screen.getByRole('dialog')
  // Blocking writers are surfaced inline inside the open dialog, not via a background toast.
  expect(screen.queryByText('writers still running')).toBeNull()
  expect(within(dialog).getByRole('button', { name: 'Retry Restore' })).toBeTruthy()
  const force = within(dialog).getByRole('button', { name: 'Force Restore Anyway' })
  expect(within(dialog).getByText(/Force only after verifying/)).toBeTruthy()
  expect(force.disabled).toBe(false)
  expect(writes).toHaveLength(1)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Retry Restore' }))
  await waitFor(() => expect(force.disabled).toBe(false))
  expect(writes).toHaveLength(2)
  expect(JSON.parse(writes[1].body)).toEqual({ force: false })

  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Force Restore Anyway' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes).toHaveLength(3)
  expect(JSON.parse(writes[2].body)).toEqual({ force: true })
  expect(await screen.findByText(/Forced restore done — Forced restore while 1 engine did not confirm shutdown/)).toBeTruthy()
})

it('Cancel on a blocked fund-state restore clears the blocked list so the next dialog starts clean', async () => {
  writeResponse = () => json(409, { code: 'writers-not-quiesced', unconfirmed: [{ exchange: 'coinbase', reason: 'ipc-timeout' }] })
  render(<BackupRestore />)
  await expandSnapshot()
  const trigger = await screen.findByRole('button', { name: ROW_FUND_RESTORE })
  fireEvent.click(trigger)
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))
  await screen.findByText(/did not respond in time/)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(trigger)
  expect(screen.queryByText(/did not respond in time/)).toBeNull()
  expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Force Restore Anyway' })).toBeNull()
})

it('full archive Restore needs Confirm Restore; Cancel sends nothing; a 409 offers Retry and explicit Force', async () => {
  writeResponse = (url, options) => JSON.parse(options.body).force
    ? json(200, { success: true, forced: true, unconfirmed: [{}], message: 'Restored 3 files' })
    : json(409, { code: 'writers-not-quiesced', unconfirmed: [{ exchange: 'gemini', reason: 'no-ack' }] })
  render(<BackupRestore />)
  await openArchivesTab()
  const trigger = await screen.findByRole('button', { name: ROW_RESTORE })
  fireEvent.click(trigger)
  expect(await screen.findByRole('heading', { name: 'Confirm Restore' })).toBeTruthy()
  expect(writes).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('heading', { name: 'Confirm Restore' })).toBeNull()
  expect(writes).toHaveLength(0)

  fireEvent.click(trigger)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Restore' }).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))
  expect(await screen.findByText(/Gemini · did not confirm shutdown/)).toBeTruthy()
  expect(screen.queryByText(/no-ack/)).toBeNull()
  expect(screen.queryByText(/Restore blocked: writers did not confirm shutdown/)).toBeNull()
  expect(writes).toHaveLength(1)
  expect(writes[0].url).toBe(`/api/backups/${FILENAME}/restore`)
  expect(screen.getByRole('button', { name: 'Retry Restore' })).toBeTruthy()
  const force = screen.getByRole('button', { name: 'Force Restore Anyway' })
  expect(force.disabled).toBe(false)
  fireEvent.click(force)
  expect(await screen.findByText(/Forced restore while 1 engine did not confirm shutdown/)).toBeTruthy()
  expect(writes).toHaveLength(2)
  expect(JSON.parse(writes[1].body).force).toBe(true)
})

it('Force Restore Anyway keeps focus and ignores repeat activation while the request is in flight', async () => {
  const forced = Promise.withResolvers()
  writeResponse = (url, options) => JSON.parse(options.body).force
    ? forced.promise
    : json(409, { code: 'writers-not-quiesced', unconfirmed: [{ exchange: 'coinbase', reason: 'ipc-timeout' }] })
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))

  const force = await screen.findByRole('button', { name: 'Force Restore Anyway' })
  force.focus()
  fireEvent.click(force)
  await waitFor(() => expect(force.getAttribute('aria-busy')).toBe('true'))
  expect(force.getAttribute('aria-disabled')).toBe('true')
  expect(force.disabled).toBe(false)
  expect(document.activeElement).toBe(force)
  fireEvent.click(force)
  expect(writes).toHaveLength(2)

  await act(async () => { forced.resolve(json(200, { success: true, message: 'Forced restore done' })) })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('announces the compatibility result politely and the fund removals as an alert', async () => {
  compatibility.funds = []
  compatibility.removedFunds = [{ exchange: 'gemini', pair: 'BTC-USD' }]
  const held = Promise.withResolvers()
  mockApi(['GET /api/backups', `GET /api/backups/${FILENAME}/compatibility`], async url =>
    String(url).endsWith('/compatibility') ? held.promise : json(200, listing))
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = screen.getByRole('dialog')
  // The region has to exist before the result arrives, or nothing is announced.
  const region = dialog.querySelector('[aria-live="polite"]')
  expect(region.textContent).toBe('')

  await act(async () => { held.resolve(json(200, compatibility)) })
  expect(region.isConnected).toBe(true)
  expect(region.textContent).toContain('This archive carries no configured funds.')
  const alert = within(dialog).getByRole('alert')
  expect(alert.textContent).toContain('These funds will be removed from the configuration.')
  expect(alert.textContent).toContain('gemini/BTC-USD')
  expect(region.contains(alert)).toBe(false)
})

it('one confirmation acknowledges only the fund removals shown in the compatibility summary', async () => {
  compatibility.removedFunds = [{ exchange: 'gemini', pair: 'BTC-USD', hasStateOnDisk: true }]
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  expect(await screen.findByText(/gemini\/BTC-USD/)).toBeTruthy()
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).queryByRole('checkbox')).toBeNull()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm Restore' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(JSON.parse(writes[0].body)).toEqual({
    force: false, acceptLegacyWithoutBase: false, acknowledgedRemovedFunds: ['gemini/BTC-USD'],
  })
})

it('compatible archive lists each fund with its dry-run or live mode inside the Confirm Restore dialog', async () => {
  compatibility.funds = [
    { exchange: 'coinbase', pair: 'ETH-USDC', productId: 'ETH-USDC', totalAllocation: 100, dryRun: true },
    { exchange: 'gemini', pair: 'BTC-USD', productId: 'BTC-USD', totalAllocation: 200, dryRun: false },
  ]
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText(/This archive restores 2 funds/)).toBeTruthy()
  expect(within(dialog).getByText('coinbase/ETH-USDC · dry-run')).toBeTruthy()
  expect(within(dialog).getByText('gemini/BTC-USD · live')).toBeTruthy()
  expect(within(dialog).queryByText(/carries no configured funds/)).toBeNull()
})

it('a compatible archive with an explicit empty funds list says it carries no configured funds', async () => {
  compatibility.funds = []
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText('This archive carries no configured funds.')).toBeTruthy()
})

it('says which global settings a compatible archive replaces and what it keeps', async () => {
  compatibility = { success: true, compatible: true }
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText('The archive replaces the fund configuration and portable global settings (backups, aggressiveness presets, UpDown, Arbitrage). This machine keeps its credentials, notifications, and Sentinel settings.')).toBeTruthy()
})

it.each([
  ['a legacy archive', { success: true, compatible: true, legacy: true }, /restores data files only/],
  ['a compatible response without a funds array', { success: true, compatible: true }, /replaces the fund configuration/],
])('%s does not render the fund preview or empty-funds notice', async (_name, response, shown) => {
  compatibility = response
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText(shown)).toBeTruthy()
  expect(within(dialog).queryByText(/carries no configured funds/)).toBeNull()
  expect(within(dialog).queryByText(/This archive restores/)).toBeNull()
})

it('a legacy archive that unexpectedly carries a funds array still renders no fund preview', async () => {
  compatibility = {
    success: true, compatible: true, legacy: true,
    funds: [{ exchange: 'coinbase', pair: 'ETH-USDC', productId: 'ETH-USDC', totalAllocation: 100, dryRun: true }],
  }
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText(/restores data files only/)).toBeTruthy()
  expect(within(dialog).queryByText(/replaces the fund configuration/)).toBeNull()
  expect(within(dialog).queryByText(/This archive restores/)).toBeNull()
  expect(within(dialog).queryByText('coinbase/ETH-USDC · dry-run')).toBeNull()
})

it('full archive Restore confirmation lives in a dialog, returns focus to Restore, and cannot be dismissed while restoring', async () => {
  let release
  writeResponse = () => {
    const { promise, resolve } = Promise.withResolvers()
    release = () => resolve(json(200, { success: true, message: 'Restored 1 files' }))
    return promise
  }
  render(<BackupRestore />)
  await openArchivesTab()
  const trigger = await screen.findByRole('button', { name: ROW_RESTORE })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByRole('heading', { name: 'Confirm Restore' })).toBeTruthy()
  expect(dialog.contains(document.activeElement)).toBe(true)

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)

  fireEvent.click(trigger)
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Restore' }).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Restoring…' })).toBeTruthy())
  const cancelEvent = new Event('cancel', { cancelable: true })
  expect(screen.getByRole('dialog').dispatchEvent(cancelEvent)).toBe(false)
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  await act(async () => { release() })
})

it('a successful restore names its recovery archive and shows the server warnings', async () => {
  writeResponse = () => json(200, {
    success: true,
    filesRestored: 3,
    configRestored: true,
    recoveryPoint: 'backup-pre.zip',
    message: 'Restored 3 files. The data it replaced is saved as backup-pre.zip; restore that backup to undo.',
    warnings: ['UpDown failed to reload restored state: boom'],
  })
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Restore' }).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))
  expect(await screen.findByText(/saved as backup-pre\.zip; restore that backup to undo\..*UpDown failed to reload restored state: boom/)).toBeTruthy()
})

it('a later clean backup dismisses the earlier sticky engine-status warning', async () => {
  const backupResponses = [
    json(200, { filename: 'b1.zip', sizeBytes: 10, warnings: ['UpDown pause failed'] }),
    json(200, { filename: 'b2.zip', sizeBytes: 10 }),
  ]
  writeResponse = () => backupResponses.shift()
  render(<BackupRestore />)
  const create = await screen.findByRole('button', { name: /Create Full Archive/ })
  fireEvent.click(create)
  expect(await screen.findByText(/Check engine status before resuming trading/)).toBeTruthy()
  fireEvent.click(create)
  expect(await screen.findByText(/Backup created: b2\.zip/)).toBeTruthy()
  expect(screen.queryByText(/Check engine status before resuming trading/)).toBeNull()
})

const healthy = { lastFailure: null, consecutiveFailures: 0 }
const failing = (error, consecutiveFailures) => ({ lastFailure: { at: Date.UTC(2026, 9, 20, 12), error }, consecutiveFailures })

it('lists each failing scheduled backup kind with its count, time and error', async () => {
  schedulerStatus = { archive: failing('zip not found', 3), fundState: failing('disk full', 1) }
  render(<BackupRestore />)
  const alert = await screen.findByRole('alert')
  const [archive, fundState] = within(alert).getAllByRole('listitem').map(item => item.textContent)
  const at = formatDateTime(schedulerStatus.archive.lastFailure.at, 'local')
  expect(archive).toBe(`Scheduled full backup: 3 consecutive failures, last at ${at} — zip not found`)
  expect(fundState).toBe(`Fund-state snapshot: 1 consecutive failure, last at ${at} — disk full`)
})

it('names an unknown kind by its key, even one an object would inherit', async () => {
  schedulerStatus = { constructor: failing('boom', 2) }
  render(<BackupRestore />)
  expect(within(await screen.findByRole('alert')).getByRole('listitem').textContent).toMatch(/^constructor: 2 consecutive failures/)
})

it('translates raw engine disconnect scheduler failures and tucks the raw string behind Technical details', async () => {
  schedulerStatus = { archive: failing('Engine coinbase is disconnected', 2) }
  render(<BackupRestore />)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Coinbase engine is offline')
  expect(alert.textContent).not.toContain('Engine coinbase is disconnected')

  const toggle = within(alert).getByRole('button', { name: 'Technical details' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(alert.textContent).toContain('Engine coinbase is disconnected · attempt 2')
})

it('scrubs secrets and stack traces in SchedulerFailuresAlert and collapses Technical details when failures update', async () => {
  schedulerStatus = {
    archive: failing('Coinbase API 401: Unauthorized Authorization: Bearer backup-secret-42\n    at req (/app/src/backup.js:9:3)', 1),
  }
  render(<BackupRestore />)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).not.toContain('backup-secret-42')
  expect(alert.textContent).not.toContain('backup.js:9:3')

  const toggle = within(alert).getByRole('button', { name: 'Technical details' })
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(alert.textContent).toContain('Coinbase API 401: Unauthorized Authorization: Bearer [REDACTED] · attempt 1')
  expect(alert.textContent).not.toContain('backup-secret-42')
  expect(alert.textContent).not.toContain('backup.js:9:3')

  schedulerStatus = { archive: failing('Engine coinbase is disconnected', 3) }
  fireEvent.click(screen.getByRole('button', { name: 'Create Full Archive' }))
  await waitFor(() => expect(alert.textContent).toContain('3 consecutive failures'))
  expect(within(alert).getByRole('button', { name: 'Technical details' }).getAttribute('aria-expanded')).toBe('false')
  expect(alert.textContent).not.toContain('Engine coinbase is disconnected · attempt 3')
})

it('omits Technical details toggle in SchedulerFailuresAlert when formatted summary matches scrubbed diagnostic', async () => {
  schedulerStatus = {
    fundState: failing('Upload failed with Authorization: Bearer backup-secret-99', 2),
  }
  render(<BackupRestore />)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Upload failed with Authorization: Bearer [REDACTED]')
  expect(alert.textContent).not.toContain('backup-secret-99')
  expect(within(alert).queryByRole('button', { name: /technical details/i })).toBeNull()
})

it.each([
  ['absent', undefined],
  ['null', null],
  ['healthy', { archive: healthy, fundState: healthy }],
])('shows no scheduler alert when the status is %s', async (_label, status) => {
  schedulerStatus = status
  render(<BackupRestore />)
  await openArchivesTab()
  await screen.findByRole('button', { name: ROW_DELETE })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('formats raw transport errors on fund-state restore through describeMutationFailure', async () => {
  writeResponse = () => json(504, { error: 'IPC request timeout (coinbase)' })
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Coinbase engine did not respond in time')
  expect(alert.textContent).toContain('refresh status before retrying')
  expect(alert.textContent).not.toContain('IPC request timeout (coinbase)')
})

it('formats raw transport errors on backup delete and hides raw detail behind collapsed Technical details', async () => {
  writeResponse = () => json(504, { error: 'IPC request timeout (coinbase)' })
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_DELETE }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete Backup' }))

  const dialog = screen.getByRole('dialog')
  const alert = await within(dialog).findByRole('alert')
  expect(alert.textContent).toContain(`Could not delete ${FILENAME}: Coinbase engine did not respond in time`)
  expect(alert.textContent).toContain('refresh status before retrying')
  expect(alert.textContent).not.toContain('IPC request timeout (coinbase)')

  const toggle = within(dialog).getByRole('button', { name: 'Technical details' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(dialog.textContent).toContain('IPC request timeout (coinbase)')
})

async function runSnapshotAllFunds() {
  fireEvent.click(await screen.findByRole('tab', { name: /Fund-State Snapshots/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Snapshot All Funds' }))
}

it('formats an engine-disconnected 409 on a fund-state snapshot through describeMutationFailure', async () => {
  writeResponse = () => json(409, { success: false, code: 'writers-not-quiesced', error: 'Engine coinbase is disconnected' })
  render(<BackupRestore />)
  await runSnapshotAllFunds()

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Snapshot failed: Coinbase engine is offline')
  expect(alert.textContent).not.toContain('Engine coinbase is disconnected')
})

it('formats a snapshot IPC timeout 504 through describeMutationFailure and advises refreshing status', async () => {
  writeResponse = () => json(504, { success: false, error: 'IPC request timeout (coinbase)' })
  render(<BackupRestore />)
  await runSnapshotAllFunds()

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Coinbase engine did not respond in time')
  expect(alert.textContent).toContain('refresh status before retrying')
  expect(alert.textContent).not.toContain('IPC request timeout (coinbase)')
})

it('keeps the server maintenance conflict message verbatim on a fund-state snapshot 409', async () => {
  const message = 'Another maintenance operation is in progress (restore archive.zip)'
  writeResponse = () => json(409, { success: false, code: 'maintenance-in-progress', error: message })
  render(<BackupRestore />)
  await runSnapshotAllFunds()

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain(`Snapshot failed: ${message}`)
})

it.each([
  ['fund-removal-unacknowledged', 'Engine coinbase is disconnected', 'Coinbase engine is offline'],
  ['restore-incomplete-recovery', 'IPC not connected (gemini)', 'Gemini engine is offline'],
])('formats raw transport errors for %s restore failures', async (code, rawError, expected) => {
  writeResponse = () => json(500, { code, error: rawError })
  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Restore' }).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain(expected)
  expect(alert.textContent).not.toContain(rawError)
  if (code === 'restore-incomplete-recovery') {
    expect(alert.textContent).toContain('Do NOT start engines')
  }
})

// Bodies below follow performRestore in src/backup/restore-coordinator.js.
const STILL_STOPPED = 'Engines stopped for the restore are still stopped: gemini BTC-USD (engine refused the start) — restart them from the dashboard.'
const BLOCKED = {
  success: false,
  code: 'writers-not-quiesced',
  error: 'Cannot restore: 1 writer(s) did not confirm shutdown (coinbase:ipc-timeout). No files were changed.',
  unconfirmed: [{ exchange: 'coinbase', reason: 'ipc-timeout' }],
  stoppedEngines: ['gemini'],
}
const BLOCKED_LEFT_STOPPED = {
  ...BLOCKED,
  error: `${BLOCKED.error} ${STILL_STOPPED}`,
  restartedEngines: [],
  restartFailed: [{ fund: 'gemini BTC-USD', error: 'engine refused the start' }],
}

async function submitRestore(path) {
  render(<BackupRestore />)
  if (path === 'full archive') {
    await openArchivesTab()
    fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Restore' }).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Restore' }))
  } else {
    await expandSnapshot()
    fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Restore Fund State' }))
  }
}

const RESTORE_PATHS = ['full archive', 'fund state']

it.each(RESTORE_PATHS)('%s: a refused restore that leaves a fund stopped names it in the dialog across Retry and in a toast that outlives it', async (path) => {
  const replies = [json(409, BLOCKED_LEFT_STOPPED), json(409, BLOCKED)]
  writeResponse = () => replies.shift()
  await submitRestore(path)

  const dialog = screen.getByRole('dialog')
  const heading = await within(dialog).findByText('Still stopped. Restart them from the dashboard.')
  expect(heading.nextElementSibling.textContent).toBe('gemini BTC-USD — engine refused the start')
  expect(screen.getByText(new RegExp('gemini BTC-USD \\(engine refused the start\\)'))).toBeTruthy()

  // The stopped fund has left the engine registry, so a retry cannot report it again.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Retry Restore' }))
  await waitFor(() => expect(writes).toHaveLength(2))
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Retry Restore' }).getAttribute('aria-busy')).not.toBe('true'))
  expect(within(dialog).getByText('gemini BTC-USD — engine refused the start')).toBeTruthy()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain(STILL_STOPPED)
})

it('a refused restore with a gateway writer warning raises a toast that carries it', async () => {
  writeResponse = () => json(409, { ...BLOCKED, warnings: ['UpDown failed to drain cleanly: boom'] })
  await submitRestore('fund state')
  expect((await screen.findByText(/UpDown failed to drain cleanly: boom/)).textContent).toContain('No files were changed.')
  expect(screen.getByRole('dialog')).toBeTruthy()
})

it.each(RESTORE_PATHS.flatMap(path => [
  ['restore-recovery-pending', 'An earlier restore journal must be recovered before applying another archive.'],
  ['restore-worker-failed', 'Restore worker terminated unexpectedly (exit 1). Writers remain stopped; the rollback journal will recover the data directory on next start.'],
  ['restore-ownership-unavailable', 'Restore ownership is held by another process.'],
  ['journal-write-failed', 'Could not persist the restore rollback journal: disk full. No destination files were changed.'],
  ['staging-failed', 'Restore failed while preparing the archive: boom. The rollback journal will recover the data directory on next start.'],
  ['restore-incomplete-recovery', 'Restore failed (boom) AND the rollback could not fully revert the data directory: a.json.'],
].map(row => [path, ...row])))('%s: %s with rolledBack false says not to start engines', async (path, code, error) => {
  writeResponse = () => json(500, { success: false, code, error, stoppedEngines: ['coinbase'], rolledBack: false })
  await submitRestore(path)
  const text = (await screen.findByRole('alert')).textContent
  expect(text).toContain(`${error} Do NOT start engines: restart the gateway to retry the rollback`)
  expect(text).not.toContain('may have been applied')
})

it.each(RESTORE_PATHS)('%s: a cleanly rolled back restore shows the server text and its warnings, not "may have been applied"', async (path) => {
  const error = 'ENOSPC: no space left on device. All files were rolled back to their pre-restore state.'
  writeResponse = () => json(500, {
    success: false, code: 'restore-apply-failed', error, stoppedEngines: ['coinbase'], restartedEngines: ['coinbase ETH-USDC'],
    warnings: ['UpDown failed to reload restored state: boom'],
  })
  await submitRestore(path)
  const text = (await screen.findByRole('alert')).textContent
  expect(text).toContain(error)
  expect(text).toContain('UpDown failed to reload restored state: boom')
  expect(text).not.toContain('may have been applied')
})

it.each(RESTORE_PATHS.flatMap(path => [
  [path, 'restore-error', () => json(500, { success: false, code: 'restore-error', error: 'boom' }), 'may have been applied'],
  [path, 'restore-failed', () => json(500, { success: false, code: 'restore-failed', error: 'boom', stoppedEngines: [] }), 'may have been applied'],
  [path, 'a reply with no body', () => new Response('', { status: 502 }), 'may have been applied'],
  [path, 'no reply', () => Promise.reject(new TypeError('Failed to fetch')), 'may have reached the server'],
]))('%s: %s still says the outcome is unknown', async (path, _name, reply, expected) => {
  writeResponse = reply
  await submitRestore(path)
  expect((await screen.findByRole('alert')).textContent).toContain(expected)
})

it('fund-state RestoreDialog disables confirm while loading preview, announces diff politely, and highlights rolled-back fills and files', async () => {
  const held = Promise.withResolvers()
  fundPreview = () => held.promise
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))

  const dialog = screen.getByRole('dialog')
  const confirm = within(dialog).getByRole('button', { name: 'Restore Fund State' })
  expect(confirm.disabled).toBe(true)
  expect(within(dialog).getByText('Loading pre-restore state diff…')).toBeTruthy()
  const region = dialog.querySelector('[aria-live="polite"]')
  expect(region).toBeTruthy()
  expect(region.textContent).toBe('')

  await act(async () => { held.resolve(json(200, DEFAULT_FUND_PREVIEW)) })
  expect(confirm.disabled).toBe(false)
  expect(region.textContent).toContain('Observed Live')
  expect(region.textContent).toContain(`Advisory preview as of ${formatDateTime(DEFAULT_FUND_PREVIEW.inspectedAt, 'local')}`)
  expect(region.textContent).toContain('Live state can change before engines stop for restore.')
  expect(region.textContent).toContain('412 fills')
  expect(region.textContent).toContain('409 fills')
  expect(region.textContent).toContain('3 recent fills would be rolled back')
  expect(region.textContent).toContain('fill-ledger.json')
  expect(region.textContent).toContain('Replace')
  expect(region.textContent).toContain('manual-trades.json')
  expect(region.textContent).toContain('Unchanged')
  expect(region.textContent).toContain('placement-intents.json')
  expect(region.textContent).toContain('Merge union')
})

it('fund-state RestoreDialog shows both state diff and unresolved-orders warning when snapshot predates placement-intent capture', async () => {
  fundPreview = () => json(200, {
    ...DEFAULT_FUND_PREVIEW,
    placementIntentsCaptured: false,
    warnings: ['This snapshot predates placement-intent capture.'],
  })
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))

  const dialog = screen.getByRole('dialog')
  expect(await within(dialog).findByText('3 recent fills would be rolled back')).toBeTruthy()
  expect(within(dialog).getByText(/This snapshot did not capture unresolved orders/)).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false)
})

it('fund-state RestoreDialog shows inline error alert with Retry when preview fails and recovers without closing', async () => {
  let calls = 0
  fundPreview = () => {
    calls += 1
    return calls === 1
      ? json(500, { success: false, error: 'temporary disk timeout' })
      : json(200, DEFAULT_FUND_PREVIEW)
  }
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))

  const dialog = screen.getByRole('dialog')
  expect(await within(dialog).findByText(/Could not load pre-restore state diff/)).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(true)

  fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
  expect(await within(dialog).findByText('3 recent fills would be rolled back')).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false)
  expect(calls).toBe(2)
})

it('fund-state RestoreDialog Refresh updates changed live data and disables confirmation after a failed refresh until a fresh preview succeeds', async () => {
  let calls = 0
  const updatedInspectedAt = '2027-01-01T02:00:00.000Z'
  const finalInspectedAt = '2027-01-01T02:05:00.000Z'
  fundPreview = () => {
    calls += 1
    if (calls === 1) return json(200, DEFAULT_FUND_PREVIEW)
    if (calls === 2) {
      return json(200, {
        ...DEFAULT_FUND_PREVIEW,
        inspectedAt: updatedInspectedAt,
        live: { ...DEFAULT_FUND_PREVIEW.live, fillCount: 415 },
        diff: { ...DEFAULT_FUND_PREVIEW.diff, totalFillsDelta: -6, fillsRolledBack: 6 },
      })
    }
    if (calls === 3) return json(500, { success: false, error: 'preview timed out' })
    return json(200, {
      ...DEFAULT_FUND_PREVIEW,
      inspectedAt: finalInspectedAt,
      live: { ...DEFAULT_FUND_PREVIEW.live, fillCount: 416 },
      diff: { ...DEFAULT_FUND_PREVIEW.diff, totalFillsDelta: -7, fillsRolledBack: 7 },
    })
  }
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))

  const dialog = screen.getByRole('dialog')
  const confirm = within(dialog).getByRole('button', { name: 'Restore Fund State' })
  expect(await within(dialog).findByText('3 recent fills would be rolled back')).toBeTruthy()
  expect(confirm.disabled).toBe(false)

  // Refresh picks up changed live state and updates the inspection timestamp.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh' }))
  expect(await within(dialog).findByText('6 recent fills would be rolled back')).toBeTruthy()
  expect(within(dialog).getByText(new RegExp(formatDateTime(updatedInspectedAt, 'local').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))).toBeTruthy()
  expect(confirm.disabled).toBe(false)

  // A failed refresh retains last-good data in useOwnedResource, so confirm must stay disabled until a fresh preview succeeds.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh' }))
  expect(await within(dialog).findByText(/Could not load pre-restore state diff: preview timed out/)).toBeTruthy()
  expect(confirm.disabled).toBe(true)

  // Retrying succeeds with fresh data and re-enables confirmation.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }))
  expect(await within(dialog).findByText('7 recent fills would be rolled back')).toBeTruthy()
  expect(confirm.disabled).toBe(false)
  expect(calls).toBe(4)
  expect(writes).toHaveLength(0)
})

it('fund-state RestoreDialog shows blocker alert, keeps Restore Fund State disabled, and allows Refresh after resolving the blocker', async () => {
  let calls = 0
  fundPreview = () => {
    calls += 1
    if (calls === 1) {
      return json(200, {
        ...DEFAULT_FUND_PREVIEW,
        restorable: false,
        blocked: {
          code: 'dca-import-pending',
          error: 'coinbase/ETH-USDC has an interrupted DCA import awaiting recovery (.dca-import-journal.json). No files were changed.',
        },
      })
    }
    return json(200, DEFAULT_FUND_PREVIEW)
  }
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))

  const dialog = screen.getByRole('dialog')
  const alert = await within(dialog).findByRole('alert')
  expect(alert.textContent).toContain('interrupted DCA import awaiting recovery')
  const confirm = within(dialog).getByRole('button', { name: 'Restore Fund State' })
  expect(confirm.disabled).toBe(true)

  fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(confirm.disabled).toBe(false))
  expect(within(dialog).queryByRole('alert')).toBeNull()
  expect(calls).toBe(2)
  expect(writes).toHaveLength(0)
})

it('formats compatibility error, exchange names, droppedFields, and layoutConflicts with collapsed Technical details', async () => {
  compatibility = {
    success: true,
    compatible: false,
    legacy: false,
    error: 'Engine coinbase is disconnected',
    droppedFields: [
      'global.backup',
      'coinbase/BTC-USDC.regime.futureThreshold',
      'cryptocom/ETH-USD.custom_flag',
    ],
    layoutConflicts: [
      { artifact: 'regime-state.json', existing: 'coinbase/BTC-USDC/regime-state.json', reason: 'archive holds a different generation' },
      { artifact: 'state.json', existing: 'cryptocom/state.json', reason: 'archive holds a different generation' },
    ],
    unresolvableLayoutExchanges: ['coinbase', 'cryptocom'],
  }

  render(<BackupRestore />)
  await openArchivesTab()
  fireEvent.click(await screen.findByRole('button', { name: ROW_RESTORE }))
  const dialog = await screen.findByRole('dialog')

  // Plain-language summaries shown by default
  expect(await within(dialog).findByText(/Coinbase engine is offline/)).toBeTruthy()
  expect(within(dialog).getByText(/Global backup settings, Coinbase BTC-USDC strategy: future threshold, Crypto\.com ETH-USD: custom flag/)).toBeTruthy()
  expect(within(dialog).getByText(/conflicting regime strategy state for Coinbase BTC-USDC, conflicting legacy fund state for Crypto\.com/)).toBeTruthy()
  expect(within(dialog).getByText(/Configure a destination fund before restoring: Coinbase, Crypto\.com\./)).toBeTruthy()

  // Raw internal paths, filenames, and backend transport error are hidden until Technical details is expanded
  expect(dialog.textContent).not.toContain('Engine coinbase is disconnected')
  expect(dialog.textContent).not.toContain('coinbase/BTC-USDC.regime.futureThreshold')
  expect(dialog.textContent).not.toContain('coinbase/BTC-USDC/regime-state.json')
  expect(dialog.textContent).not.toContain('cryptocom/state.json')

  // Expanding each Technical details toggle reveals the exact raw diagnostics
  const toggles = within(dialog).getAllByRole('button', { name: 'Technical details' })
  expect(toggles).toHaveLength(3)
  for (const toggle of toggles) {
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  }

  expect(dialog.textContent).toContain('global.backup')
  expect(dialog.textContent).toContain('coinbase/BTC-USDC.regime.futureThreshold')
  expect(dialog.textContent).toContain('cryptocom/ETH-USD.custom_flag')
  expect(dialog.textContent).toContain('Engine coinbase is disconnected')
  expect(dialog.textContent).toContain('regime-state.json (vs coinbase/BTC-USDC/regime-state.json)')
  expect(dialog.textContent).toContain('state.json (vs cryptocom/state.json)')
})

it('wraps FundStateDiffPreview table in a horizontally scrollable region inside its bordered container', async () => {
  render(<BackupRestore />)
  await expandSnapshot()
  fireEvent.click(await screen.findByRole('button', { name: ROW_FUND_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  await within(dialog).findByText('3 recent fills would be rolled back')

  const scrollRegion = within(dialog).getByRole('region', { name: 'Pre-restore state comparison' })
  expect(scrollRegion.className).toContain('overflow-x-auto')
  expect(scrollRegion.parentElement.className).toContain('border')
  expect(scrollRegion.parentElement.className).toContain('rounded-md')
  const table = scrollRegion.querySelector('table')
  expect(table).toBeTruthy()
  expect(within(table).getByText('Field')).toBeTruthy()
  expect(within(table).getByText('Observed Live')).toBeTruthy()
  expect(within(table).getByText('Snapshot')).toBeTruthy()
  expect(within(table).getByText('3 recent fills would be rolled back')).toBeTruthy()
})

it('shows manifest-only status, marks a snapshot invalid after rejected preview, persists across refresh, and clears after repair', async () => {
  let serverSnapshots = [
    {
      snapshotId: 'snap-1',
      sizeBytes: 512,
      createdAt: '2026-10-20T00:00:00Z',
      verificationStatus: 'manifest-only',
      funds: [{ exchange: 'coinbase', pair: 'ETH-USDC', files: ['fill-ledger.json'] }],
    },
    {
      snapshotId: 'snap-2',
      sizeBytes: 512,
      createdAt: '2026-10-19T00:00:00Z',
      verificationStatus: 'manifest-only',
      funds: [{ exchange: 'coinbase', pair: 'ETH-USDC', files: ['fill-ledger.json'] }],
    },
  ]
  let previewInvalid = true

  mockApi([
    'GET /api/backups',
    `GET ${FUND_PREVIEW_PATH}`,
  ], async (url) => {
    if (String(url).endsWith('/preview')) {
      if (previewInvalid) {
        serverSnapshots = serverSnapshots.map(s => (
          s.snapshotId === 'snap-1'
            ? {
              ...s,
              verificationStatus: 'invalid',
              verificationError: 'Fund-state snapshot is incomplete or invalid: corrupt fill-ledger.json',
              verifiedAt: '2027-01-01T01:55:00.000Z',
            }
            : s
        ))
        return json(200, {
          ...DEFAULT_FUND_PREVIEW,
          restorable: false,
          blocked: {
            code: 'snapshot-invalid',
            error: 'Fund-state snapshot is incomplete or invalid: corrupt fill-ledger.json',
          },
          live: null,
          snapshot: null,
          diff: null,
          files: [],
        })
      }
      serverSnapshots = serverSnapshots.map(s => {
        if (s.snapshotId !== 'snap-1') return s
        const { verificationError: _err, verifiedAt: _at, ...rest } = s
        return { ...rest, verificationStatus: 'manifest-only' }
      })
      return json(200, DEFAULT_FUND_PREVIEW)
    }
    return json(200, { ...listing, fundStateBackups: serverSnapshots })
  })

  const firstRender = render(<BackupRestore />)

  // Manifest-only notice and badges are shown before any preview runs.
  expect(await screen.findByText(/Listed from snapshot manifests\. Accounting payloads are verified when you open Restore\./)).toBeTruthy()
  const snapshotsTab = screen.getByRole('tab', { name: /Fund-State Snapshots/ })
  expect(within(snapshotsTab).getByText('2')).toBeTruthy()
  const snap1Toggle = screen.getByRole('button', { name: /snap-1/ })
  expect(within(snap1Toggle).getByText('Manifest only')).toBeTruthy()

  // Expand snap-1 and trigger strict preview, which rejects it as snapshot-invalid.
  fireEvent.click(snap1Toggle)
  fireEvent.click(screen.getByRole('button', { name: ROW_FUND_RESTORE }))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText(/corrupt fill-ledger\.json/)).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(true)

  // Closing the dialog reveals the row immediately marked Invalid and tab count decremented to 1.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(within(snapshotsTab).getByText('1')).toBeTruthy()
  expect(within(snap1Toggle).getByText('Invalid')).toBeTruthy()
  expect(screen.getByText(/Snapshot failed payload verification and cannot be restored\./)).toBeTruthy()
  expect(screen.queryByRole('button', { name: ROW_FUND_RESTORE })).toBeNull()
  expect(screen.getByRole('button', { name: 'Inspect invalid snapshot snap-1 for coinbase/ETH-USDC' })).toBeTruthy()

  // By fund view also reflects the invalid status on the group header and entry row.
  fireEvent.click(screen.getByRole('button', { name: 'By fund' }))
  const fundGroupToggle = screen.getByRole('button', { name: /coinbase · ETH-USDC/ })
  expect(within(fundGroupToggle).getByText('1 invalid')).toBeTruthy()
  fireEvent.click(fundGroupToggle)
  expect(screen.getByRole('button', { name: 'Inspect invalid snapshot snap-1 for coinbase/ETH-USDC' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Restore fund state for coinbase/ETH-USDC from snap-2' })).toBeTruthy()

  // Simulate a page refresh: server returns the recorded invalid evidence, so snap-1 stays Invalid.
  firstRender.unmount()
  render(<BackupRestore />)
  const refreshedTab = await screen.findByRole('tab', { name: /Fund-State Snapshots/ })
  expect(within(refreshedTab).getByText('1')).toBeTruthy()
  const refreshedSnap1 = screen.getByRole('button', { name: /snap-1/ })
  expect(within(refreshedSnap1).getByText('Invalid')).toBeTruthy()
  fireEvent.click(refreshedSnap1)

  // After repairing the snapshot on disk, inspecting it again clears the Invalid status.
  previewInvalid = false
  fireEvent.click(screen.getByRole('button', { name: 'Inspect invalid snapshot snap-1 for coinbase/ETH-USDC' }))
  const repairedDialog = await screen.findByRole('dialog')
  await waitFor(() => expect(within(repairedDialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(repairedDialog).getByRole('button', { name: 'Cancel' }))

  expect(within(refreshedTab).getByText('2')).toBeTruthy()
  expect(within(refreshedSnap1).getByText('Manifest only')).toBeTruthy()
  expect(screen.getByRole('button', { name: ROW_FUND_RESTORE })).toBeTruthy()
})

it('preserves the Invalid badge on a multi-fund snapshot when previewing a healthy fund while keeping scoped restore available', async () => {
  const btcPreviewPath = '/api/backups/fund-state/snap-multi/coinbase/BTC-USDC/preview'
  const ethPreviewPath = '/api/backups/fund-state/snap-multi/coinbase/ETH-USDC/preview'
  const multiSnapshots = [
    {
      snapshotId: 'snap-multi',
      sizeBytes: 1024,
      createdAt: '2026-10-20T00:00:00Z',
      verificationStatus: 'invalid',
      verificationError: 'Fund-state snapshot is incomplete or invalid: coinbase/ETH-USDC/fill-ledger.json is corrupt',
      verifiedAt: '2027-01-01T02:00:00.000Z',
      funds: [
        { exchange: 'coinbase', pair: 'BTC-USDC', files: ['fill-ledger.json'] },
        { exchange: 'coinbase', pair: 'ETH-USDC', files: ['fill-ledger.json'] },
      ],
    },
    {
      snapshotId: 'snap-healthy',
      sizeBytes: 512,
      createdAt: '2026-10-19T00:00:00Z',
      verificationStatus: 'manifest-only',
      funds: [
        { exchange: 'coinbase', pair: 'BTC-USDC', files: ['fill-ledger.json'] },
      ],
    },
  ]

  mockApi([
    'GET /api/backups',
    `GET ${btcPreviewPath}`,
    `GET ${ethPreviewPath}`,
  ], async (url) => {
    const href = String(url)
    if (href.endsWith(btcPreviewPath)) {
      return json(200, {
        ...DEFAULT_FUND_PREVIEW,
        snapshotId: 'snap-multi',
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        restorable: true,
        blocked: null,
        snapshotVerificationStatus: 'invalid',
      })
    }
    if (href.endsWith(ethPreviewPath)) {
      return json(200, {
        ...DEFAULT_FUND_PREVIEW,
        snapshotId: 'snap-multi',
        exchange: 'coinbase',
        pair: 'ETH-USDC',
        restorable: false,
        blocked: {
          code: 'snapshot-invalid',
          error: 'Fund-state snapshot is incomplete or invalid: coinbase/ETH-USDC/fill-ledger.json is corrupt',
        },
        snapshotVerificationStatus: 'invalid',
        live: null,
        snapshot: null,
        diff: null,
        files: [],
      })
    }
    return json(200, { ...listing, fundStateBackups: multiSnapshots })
  })

  render(<BackupRestore />)

  const snapshotsTab = await screen.findByRole('tab', { name: /Fund-State Snapshots/ })
  expect(within(snapshotsTab).getByText('1')).toBeTruthy()
  const multiToggle = screen.getByRole('button', { name: /snap-multi/ })
  expect(within(multiToggle).getByText('Invalid')).toBeTruthy()

  // Expand snap-multi and inspect the healthy fund coinbase/BTC-USDC: scoped restore is enabled.
  fireEvent.click(multiToggle)
  fireEvent.click(screen.getByRole('button', { name: 'Inspect invalid snapshot snap-multi for coinbase/BTC-USDC' }))
  const btcDialog = await screen.findByRole('dialog')
  await waitFor(() => expect(within(btcDialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(false))
  fireEvent.click(within(btcDialog).getByRole('button', { name: 'Cancel' }))

  // Closing the healthy sibling preview must NOT clear the snapshot-wide Invalid badge or increment available count.
  expect(within(snapshotsTab).getByText('1')).toBeTruthy()
  expect(within(multiToggle).getByText('Invalid')).toBeTruthy()
  expect(screen.getByText(/coinbase\/ETH-USDC\/fill-ledger\.json is corrupt/)).toBeTruthy()

  // Inspecting the malformed sibling coinbase/ETH-USDC still blocks restore.
  fireEvent.click(screen.getByRole('button', { name: 'Inspect invalid snapshot snap-multi for coinbase/ETH-USDC' }))
  const ethDialog = await screen.findByRole('dialog')
  expect(await within(ethDialog).findByText(/coinbase\/ETH-USDC\/fill-ledger\.json is corrupt/)).toBeTruthy()
  expect(within(ethDialog).getByRole('button', { name: 'Restore Fund State' }).disabled).toBe(true)
})
