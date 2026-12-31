import React from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, screen, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import { renderWithToasts as render } from './renderWithToasts'
import BackupRestore from '../src/components/BackupRestore'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const ROW_FUND_RESTORE = /^Restore fund state for /
const accessibleNames = buttons => buttons.map(button => button.getAttribute('aria-label'))

function makeSnapshots(count = 24) {
  return Array.from({ length: count }, (_, index) => {
    const hour = String(count - index).padStart(2, '0')
    return {
      snapshotId: `2026-12-28T${hour}-00-00Z`,
      createdAt: new Date(Date.UTC(2026, 11, 28, count - index, 0, 0)).toISOString(),
      sizeBytes: 18_400 + index * 100,
      funds: [
        { exchange: 'coinbase', pair: 'BTC-USD', files: ['regime-state.json', 'fill-ledger.json', 'manual-trades.json', 'meta.json'] },
        { exchange: 'kraken', pair: 'SOL-USD', files: ['regime-state.json', 'fill-ledger.json'] },
      ],
    }
  })
}

const DEFAULT_PAYLOAD = {
  config: {
    enabled: true,
    intervalMs: 24 * 60 * 60 * 1000,
    maxBackups: 7,
    fundStateIntervalMs: 60 * 60 * 1000,
    fundStateMaxBackups: 24,
    includePriceCache: false,
  },
  backups: [
    { filename: 'backup-2026-12-28-1600.tar.gz', sizeBytes: 12_400_000, createdAt: '2026-12-28T16:00:00Z' },
    { filename: 'backup-2026-12-27-1600.tar.gz', sizeBytes: 11_900_000, createdAt: '2026-12-27T16:00:00Z' },
  ],
  fundStateBackups: makeSnapshots(24),
}

function mountPage(path = '/backups', payload = DEFAULT_PAYLOAD) {
  window.history.replaceState({}, '', path)
  mockApi(['GET /api/backups'], async () => jsonReply(payload))
  return render(
    <BrowserRouter>
      <BackupRestore />
    </BrowserRouter>,
  )
}

beforeEach(() => {
  window.history.replaceState({}, '', '/backups')
})

describe('BackupRestore tabs, fund filter, grouping, pagination, and URL params', () => {
  it('renders three WorkspaceTabs with count badges and header Create Backup Now button', async () => {
    mountPage()
    const tablist = await screen.findByRole('tablist', { name: 'Backup sections' })
    const snapshotsTab = within(tablist).getByRole('tab', { name: /Fund-State Snapshots/ })
    const archivesTab = within(tablist).getByRole('tab', { name: /Full Archives/ })
    const settingsTab = within(tablist).getByRole('tab', { name: 'Settings' })

    expect(snapshotsTab.getAttribute('aria-selected')).toBe('true')
    expect(within(snapshotsTab).getByText('24')).toBeTruthy()
    expect(within(archivesTab).getByText('2')).toBeTruthy()
    expect(settingsTab.getAttribute('aria-selected')).toBe('false')

    const header = screen.getByRole('banner')
    expect(within(header).getByRole('button', { name: 'Create Backup Now' })).toBeTruthy()
  })

  it('keeps scheduler failure banner visible above the tab bar on every tab', async () => {
    mountPage('/backups', {
      ...DEFAULT_PAYLOAD,
      schedulerStatus: {
        fundState: { lastFailure: { at: Date.UTC(2026, 11, 28, 12), error: 'disk full' }, consecutiveFailures: 2 },
      },
    })

    expect(await screen.findByText('Scheduled backups are failing')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByText('Scheduled backups are failing')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
    expect(screen.getByText('Scheduled backups are failing')).toBeTruthy()
  })

  it('renders snapshot rows collapsed by default with summary metadata and filters by fund', async () => {
    mountPage()
    const firstRowToggle = await screen.findByRole('button', { name: /2026-12-28T24-00-00Z/ })
    expect(firstRowToggle.getAttribute('aria-expanded')).toBe('false')
    expect(firstRowToggle.textContent).toContain('6 files')
    expect(firstRowToggle.textContent).toContain('2 funds')
    expect(screen.queryByRole('button', { name: ROW_FUND_RESTORE })).toBeNull()

    // Expand the first row: both funds are visible before filtering
    fireEvent.click(firstRowToggle)
    expect(firstRowToggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getAllByRole('button', { name: ROW_FUND_RESTORE })).toHaveLength(2)
    expect(screen.getByText(/coinbase · BTC-USD · 4 files/)).toBeTruthy()
    expect(screen.getByText(/kraken · SOL-USD · 2 files/)).toBeTruthy()

    // Select a single fund: hides restore buttons for all other funds and updates URL
    const fundSelect = screen.getByLabelText('Fund')
    fireEvent.change(fundSelect, { target: { value: 'coinbase/BTC-USD' } })
    expect(screen.getAllByRole('button', { name: ROW_FUND_RESTORE })).toHaveLength(1)
    expect(screen.getByText(/coinbase · BTC-USD · 4 files/)).toBeTruthy()
    expect(screen.queryByText(/kraken · SOL-USD · 2 files/)).toBeNull()
    expect(window.location.search).toBe('?fund=coinbase%2FBTC-USD')
  })

  it('switches between By time and By fund grouping', async () => {
    mountPage('/backups', {
      ...DEFAULT_PAYLOAD,
      fundStateBackups: makeSnapshots(3),
    })

    await screen.findByRole('button', { name: /2026-12-28T03-00-00Z/ })
    const groupToggle = screen.getByRole('group', { name: 'Group snapshots' })
    const byTimeBtn = within(groupToggle).getByRole('button', { name: 'By time' })
    const byFundBtn = within(groupToggle).getByRole('button', { name: 'By fund' })
    expect(byTimeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(byFundBtn.getAttribute('aria-pressed')).toBe('false')

    fireEvent.click(byFundBtn)
    expect(byFundBtn.getAttribute('aria-pressed')).toBe('true')
    const coinbaseGroup = screen.getByRole('button', { name: /coinbase · BTC-USD/ })
    const krakenGroup = screen.getByRole('button', { name: /kraken · SOL-USD/ })
    expect(coinbaseGroup.getAttribute('aria-expanded')).toBe('false')
    expect(coinbaseGroup.textContent).toContain('3 snapshots')
    expect(coinbaseGroup.textContent).toContain('12 files')
    expect(krakenGroup.textContent).toContain('3 snapshots')

    fireEvent.click(coinbaseGroup)
    expect(screen.getAllByRole('button', { name: ROW_FUND_RESTORE })).toHaveLength(3)
    expect(screen.getByText(/2026-12-28T03-00-00Z/)).toBeTruthy()
    expect(screen.getByText(/2026-12-28T01-00-00Z/)).toBeTruthy()
  })

  it('labels whole-snapshot sizes explicitly and omits per-fund byte sums for multi-fund snapshots', async () => {
    const mixedFundSnapshots = [
      {
        snapshotId: '2026-12-28T10-00-00Z',
        createdAt: '2026-12-28T10:00:00Z',
        sizeBytes: 100 * 1024 * 1024,
        funds: [
          { exchange: 'coinbase', pair: 'BTC-USD', files: ['regime-state.json'] },
          {
            exchange: 'kraken',
            pair: 'ETH-USD',
            files: ['regime-state.json', 'fill-ledger.json', 'manual-trades.json', 'orders.json', 'meta.json'],
          },
        ],
      },
      {
        snapshotId: '2026-12-28T09-00-00Z',
        createdAt: '2026-12-28T09:00:00Z',
        sizeBytes: 50 * 1024 * 1024,
        funds: [
          { exchange: 'coinbase', pair: 'BTC-USD', files: ['regime-state.json'] },
          {
            exchange: 'kraken',
            pair: 'ETH-USD',
            files: ['regime-state.json', 'fill-ledger.json', 'manual-trades.json', 'orders.json', 'meta.json'],
          },
        ],
      },
    ]

    mountPage('/backups', {
      ...DEFAULT_PAYLOAD,
      fundStateBackups: mixedFundSnapshots,
    })

    // Unfiltered By time shows the whole snapshot size alongside all funds/files
    const firstSnapshot = await screen.findByRole('button', { name: /2026-12-28T10-00-00Z/ })
    expect(firstSnapshot.textContent).toContain('100.0 MB')
    expect(firstSnapshot.textContent).not.toContain('(whole snapshot)')
    expect(firstSnapshot.textContent).toContain('6 files')
    expect(firstSnapshot.textContent).toContain('2 funds')

    // Filtered By time labels the whole snapshot size alongside the matching fund/file count
    const fundSelect = screen.getByLabelText('Fund')
    fireEvent.change(fundSelect, { target: { value: 'coinbase/BTC-USD' } })
    const filteredFirst = screen.getByRole('button', { name: /2026-12-28T10-00-00Z/ })
    expect(filteredFirst.textContent).toContain('100.0 MB (whole snapshot)')
    expect(filteredFirst.textContent).toContain('1 file')
    expect(filteredFirst.textContent).toContain('1 matching fund')

    const filteredSecond = screen.getByRole('button', { name: /2026-12-28T09-00-00Z/ })
    expect(filteredSecond.textContent).toContain('50.0 MB (whole snapshot)')
    expect(filteredSecond.textContent).toContain('1 file')
    expect(filteredSecond.textContent).toContain('1 matching fund')

    // By fund omits invented per-fund byte sums from group summaries and labels entry sizes as whole snapshot
    fireEvent.change(fundSelect, { target: { value: '' } })
    const groupToggle = screen.getByRole('group', { name: 'Group snapshots' })
    fireEvent.click(within(groupToggle).getByRole('button', { name: 'By fund' }))

    const tinyFundGroup = screen.getByRole('button', { name: /coinbase · BTC-USD/ })
    expect(tinyFundGroup.textContent).toContain('2 snapshots')
    expect(tinyFundGroup.textContent).toContain('2 files')
    expect(tinyFundGroup.textContent).not.toMatch(/\b(B|KB|MB|GB)\b/)

    const largeFundGroup = screen.getByRole('button', { name: /kraken · ETH-USD/ })
    expect(largeFundGroup.textContent).toContain('2 snapshots')
    expect(largeFundGroup.textContent).toContain('10 files')
    expect(largeFundGroup.textContent).not.toMatch(/\b(B|KB|MB|GB)\b/)

    fireEvent.click(tinyFundGroup)
    expect(screen.getByText(/1 file · 100\.0 MB \(whole snapshot\)/)).toBeTruthy()
    expect(screen.getByText(/1 file · 50\.0 MB \(whole snapshot\)/)).toBeTruthy()

    fireEvent.click(largeFundGroup)
    expect(screen.getByText(/5 files · 100\.0 MB \(whole snapshot\)/)).toBeTruthy()
    expect(screen.getByText(/5 files · 50\.0 MB \(whole snapshot\)/)).toBeTruthy()
  })

  it('paginates snapshots at 10 items per page with Previous and Next controls', async () => {
    mountPage()
    await screen.findByRole('button', { name: /2026-12-28T24-00-00Z/ })

    const nav = screen.getByRole('navigation', { name: 'Fund-state snapshots pages' })
    expect(within(nav).getByText('Rows 1 to 10 of 24 · Page 1 of 3')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /2026-12-28T14-00-00Z/ })).toBeNull()

    fireEvent.click(within(nav).getByRole('button', { name: 'Next' }))
    expect(within(nav).getByText('Rows 11 to 20 of 24 · Page 2 of 3')).toBeTruthy()
    expect(screen.getByRole('button', { name: /2026-12-28T14-00-00Z/ })).toBeTruthy()

    fireEvent.click(within(nav).getByRole('button', { name: 'Next' }))
    expect(within(nav).getByText('Rows 21 to 24 of 24 · Page 3 of 3')).toBeTruthy()

    fireEvent.click(within(nav).getByRole('button', { name: 'Previous' }))
    expect(within(nav).getByText('Rows 11 to 20 of 24 · Page 2 of 3')).toBeTruthy()
  })

  it('tells the operator to turn on Scheduled Backups when none are saved and scheduling is off', async () => {
    mountPage('/backups?tab=archives', { ...DEFAULT_PAYLOAD, backups: [], config: { ...DEFAULT_PAYLOAD.config, enabled: false } })
    expect(await screen.findByText('No backups yet. Create one manually or turn on Scheduled Backups in Settings.')).toBeTruthy()
  })

  it('keeps the scheduled-backup wording while scheduling is on', async () => {
    mountPage('/backups?tab=archives', { ...DEFAULT_PAYLOAD, backups: [] })
    expect(await screen.findByText('No backups yet. Create one manually or wait for the scheduled backup.')).toBeTruthy()
  })

  it('supports URL query parameters for tab and fund', async () => {
    mountPage('/backups?tab=archives')
    expect(await screen.findByRole('heading', { level: 2, name: 'Full Archives (2)' })).toBeTruthy()
    expect(screen.getByText('backup-2026-12-28-1600.tar.gz')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }))
    expect(window.location.search).toBe('?tab=settings')
  })

  it('initializes filtered fund view from URL query parameters', async () => {
    mountPage('/backups?tab=snapshots&fund=kraken/SOL-USD')
    const fundSelect = await screen.findByLabelText('Fund')
    expect(fundSelect.value).toBe('kraken/SOL-USD')

    fireEvent.click(screen.getByRole('button', { name: /2026-12-28T24-00-00Z/ }))
    expect(screen.getAllByRole('button', { name: ROW_FUND_RESTORE })).toHaveLength(1)
    expect(screen.getByText(/kraken · SOL-USD · 2 files/)).toBeTruthy()
    expect(screen.queryByText(/coinbase · BTC-USD · 4 files/)).toBeNull()
  })

  it('names each row action after its fund and snapshot or archive in both groupings', async () => {
    mountPage('/backups', { ...DEFAULT_PAYLOAD, fundStateBackups: makeSnapshots(2) })
    fireEvent.click(await screen.findByRole('button', { name: /2026-12-28T02-00-00Z/ }))
    fireEvent.click(screen.getByRole('button', { name: /2026-12-28T01-00-00Z/ }))
    expect(accessibleNames(screen.getAllByRole('button', { name: ROW_FUND_RESTORE }))).toEqual([
      'Restore fund state for coinbase/BTC-USD from 2026-12-28T02-00-00Z',
      'Restore fund state for kraken/SOL-USD from 2026-12-28T02-00-00Z',
      'Restore fund state for coinbase/BTC-USD from 2026-12-28T01-00-00Z',
      'Restore fund state for kraken/SOL-USD from 2026-12-28T01-00-00Z',
    ])

    fireEvent.click(screen.getByRole('button', { name: 'By fund' }))
    fireEvent.click(screen.getByRole('button', { name: /coinbase · BTC-USD/ }))
    expect(accessibleNames(screen.getAllByRole('button', { name: ROW_FUND_RESTORE }))).toEqual([
      'Restore fund state for coinbase/BTC-USD from 2026-12-28T02-00-00Z',
      'Restore fund state for coinbase/BTC-USD from 2026-12-28T01-00-00Z',
    ])

    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    for (const { filename } of DEFAULT_PAYLOAD.backups) {
      expect(screen.getByRole('button', { name: `Restore ${filename}` }).textContent).toBe('Restore')
      expect(screen.getByRole('button', { name: `Delete ${filename}` }).textContent).toBe('Delete')
    }
  })

  it('moves focus to the fund filter after Show all funds clears an empty filter', async () => {
    mountPage('/backups?fund=gemini/ETH-USD')
    const showAll = await screen.findByRole('button', { name: 'Show all funds' })
    showAll.focus()
    fireEvent.click(showAll)
    const fundSelect = screen.getByLabelText('Fund')
    expect(fundSelect.value).toBe('')
    expect(document.activeElement).toBe(fundSelect)
  })

  it('preserves unsaved settings across tab switches and shows the sticky save bar only on Settings', async () => {
    mountPage('/backups?tab=settings')
    const maxBackups = await screen.findByLabelText('Max Backups')
    fireEvent.change(maxBackups, { target: { value: '12' } })
    fireEvent.blur(maxBackups)

    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save Settings' })).toBeTruthy()

    // Switch to Full Archives: sticky save bar hides, Settings tab shows Unsaved badge, no blocker modal
    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.queryByText('Discard Unsaved Changes?')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()
    expect(screen.getByText('backup-2026-12-28-1600.tar.gz')).toBeTruthy()

    // Switch back to Settings: draft value and sticky save bar are intact
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    expect(screen.getByLabelText('Max Backups').value).toBe('12')
    expect(screen.getByRole('button', { name: 'Save Settings' })).toBeTruthy()
  })
})
