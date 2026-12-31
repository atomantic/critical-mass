import React from 'react'
import { TransformStream } from 'node:stream/web'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import BackupRestore from '../src/components/BackupRestore'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'



const notificationConfig = { enabled: true, telegram: { botToken: 'masked...0000', chatId: 'fixture-chat' }, rateLimitMs: 5000, dailySummaryHour: 20, quietHours: { enabled: false, start: 23, end: 7 }, events: {} }
const backupConfig = { enabled: true, intervalMs: 86400000, fundStateIntervalMs: 3600000, maxBackups: 7, fundStateMaxBackups: 24, includePriceCache: false }
const backup = { filename: 'fixture.zip', createdAt: '2026-12-01T00:00:00Z', sizeBytes: 10 }
const warning = 'Engine coinbase failed to resume after backup'
const readNotifications = 'GET /api/notifications/config'
const writeNotifications = 'PUT /api/notifications/config'
const readBackups = 'GET /api/backups'
const writeBackups = 'PUT /api/backups/config'
const createBackup = 'POST /api/backups'
const backupList = (backups = []) => ({ config: backupConfig, backups, fundStateBackups: [] })
const input = label => screen.getByLabelText(label, { exact: true })
const button = name => screen.getByRole('button', { name, exact: true })
const click = name => fireEvent.click(button(name))
const change = (label, value) => fireEvent.change(input(label), { target: { value } })
const locked = label => input(label).matches(':disabled')
const toast = text => screen.getByText(text).closest('[role="alert"]')
const configReads = calls => calls.filter(request => request.method === 'GET' && new URL(request.url).pathname === '/api/notifications/config').length
// Showing the tab again re-reads the notification settings while connected.
const showTab = () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  visibility.mockReturnValue('visible')
  document.dispatchEvent(new Event('visibilitychange'))
  visibility.mockRestore()
}

async function mount(Page, initialRoutes = {}) {
  let routes
  if (Page === NotificationsConfig) {
    fakeRealtime({ shared: true })
    routes = { [readNotifications]: notificationConfig, 'GET /api/notifications/stats': {} }
  } else {
    routes = { [readBackups]: backupList() }
  }
  Object.assign(routes, initialRoutes)
  const api = mockApi(routes)
  await act(async () => { render(<Page />) })
  if (Page === BackupRestore) {
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
  }
  return { routes, calls: api.calls }
}

for (const [Page, writeRoute, label, save, _before, after, edited] of [
  [NotificationsConfig, writeNotifications, 'Batch Window', 'Save', '5', '5.5', '6'],
  [BackupRestore, writeBackups, 'Max Backups', 'Save Settings', '7', '8', '9'],
]) describe(`${Page.name} owned settings transaction (#948)`, () => {
  it('synchronously blocks duplicate saves and edits until the write and reconciliation settle', async () => {
    const { routes, calls } = await mount(Page)
    const write = Promise.withResolvers()
    routes[writeRoute] = () => write.promise
    change(label, edited)
    fireEvent.blur(input(label))
    const submit = button(save)
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(calls.filter(request => request.method === 'PUT')).toHaveLength(1)
    expect(locked(label)).toBe(true)
    expect(input(label).value).toBe(edited)
    if (Page === NotificationsConfig) {
      const reads = configReads(calls)
      await act(async () => { write.resolve({ success: true, config: { ...notificationConfig, rateLimitMs: 5500 } }) })
      // The PUT answers with the saved config, so nothing re-reads it.
      expect(configReads(calls)).toBe(reads)
    } else {
      const body = new TransformStream()
      await act(async () => { write.resolve(new Response(body.readable, { headers: { 'Content-Type': 'application/json' } })) })
      expect(locked(label)).toBe(true)
      const writer = body.writable.getWriter()
      await act(async () => {
        await writer.write(new TextEncoder().encode(JSON.stringify({ success: true, config: { ...backupConfig, maxBackups: 8 } })))
        await writer.close()
      })
    }
    expect(locked(label)).toBe(false)
    expect(input(label).value).toBe(after)
    expect((await calls.find(request => request.method === 'PUT').json())[Page === NotificationsConfig ? 'rateLimitMs' : 'maxBackups'])
      .toBe(Page === NotificationsConfig ? Number(edited) * 1000 : Number(edited))
  })

  for (const failure of ['http', 'network']) it(`preserves unsaved settings on ${failure} failure and releases the save gate`, async () => {
    const { routes } = await mount(Page)
    change(label, edited)
    if (Page === NotificationsConfig) change('Bot Token', 'synthetic-new-token')
    routes[writeRoute] = failure === 'http'
      ? Response.json({ errors: ['First validation issue', 'Second validation issue'] }, { status: 400 })
      : () => { throw new Error('Synthetic transport failure') }
    await act(async () => { click(save) })
    expect(locked(label)).toBe(false)
    expect(input(label).value).toBe(edited)
    expect(toast(failure === 'http' ? /First validation issue; Second validation issue/ : /Synthetic transport failure/)).toBeTruthy()
    if (Page === NotificationsConfig) expect(input('Bot Token').value).toBe('synthetic-new-token')
  })
})

describe('notification save adoption and token ownership', () => {
  const saved = overrides => ({ success: true, config: { ...notificationConfig, ...overrides } })

  it('adopts the saved config without a readback and clears only a successfully saved token', async () => {
    const { routes, calls } = await mount(NotificationsConfig)
    const reads = configReads(calls)
    change('Bot Token', 'synthetic-new-token')
    routes[writeNotifications] = saved({ telegram: { botToken: '••••••••', chatId: 'fixture-chat' } })
    await act(async () => { click('Save') })
    expect(input('Bot Token').value).toBe('')
    expect(input('Bot Token').placeholder).toBe('••••••••')
    expect(locked('Bot Token')).toBe(false)
    expect(toast('Settings saved.')).toBeTruthy()
    expect(configReads(calls)).toBe(reads)
    expect((await calls.find(request => request.method === 'PUT').json()).telegram.botToken).toBe('synthetic-new-token')
  })

  it('refreshes notification config on clean tab focus while connected to pick up cross-tab edits', async () => {
    const { routes, calls } = await mount(NotificationsConfig)
    expect(configReads(calls)).toBe(1)
    expect(input('Batch Window').value).toBe('5')

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    routes[readNotifications] = { ...notificationConfig, rateLimitMs: 8000 }
    visibility.mockReturnValue('visible')
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    visibility.mockRestore()

    expect(configReads(calls)).toBe(2)
    expect(input('Batch Window').value).toBe('8')
  })

  it('keeps the page and unsaved edits on screen when a refresh fails', async () => {
    const { routes } = await mount(NotificationsConfig)
    routes[readNotifications] = new Response(null, { status: 503 })
    await act(async () => { showTab() })
    expect(input('Batch Window').value).toBe('5')
    expect(screen.getByText(/Settings may be out of date: Failed to load notifications config: the server is temporarily unavailable/)).toBeTruthy()
    const read = Promise.withResolvers()
    routes[readNotifications] = () => read.promise
    click('Refresh')
    change('Batch Window', '6')
    change('Bot Token', 'synthetic-next-token')
    await act(async () => { read.resolve(notificationConfig) })
    expect(input('Batch Window').value).toBe('6')
    expect(input('Bot Token').value).toBe('synthetic-next-token')
    expect(screen.queryByText(/Settings may be out of date/)).toBeNull()
  })

  it('shows a network refresh failure inline', async () => {
    const { routes } = await mount(NotificationsConfig)
    routes[readNotifications] = () => { throw new Error('Synthetic refresh failure') }
    await act(async () => { showTab() })
    expect(locked('Batch Window')).toBe(false)
    expect(screen.getByText(/Settings may be out of date: Synthetic refresh failure/)).toBeTruthy()
  })

  it('ignores an older read that answers after a newer save and never sends a stored mask', async () => {
    const { routes, calls } = await mount(NotificationsConfig)
    const stale = Promise.withResolvers()
    routes[readNotifications] = () => stale.promise
    await act(async () => { showTab() })
    change('Batch Window', '6')
    fireEvent.blur(input('Batch Window'))
    routes[writeNotifications] = saved({ rateLimitMs: 6000 })
    await act(async () => { click('Save') })
    expect(toast('Settings saved.')).toBeTruthy()
    await act(async () => { stale.resolve(notificationConfig) })
    expect(input('Batch Window').value).toBe('6')
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    expect((await calls.filter(request => request.method === 'PUT').at(-1).json()).telegram).not.toHaveProperty('botToken')
  })

  it('reports a save the server did not confirm and keeps the edit', async () => {
    const { routes } = await mount(NotificationsConfig)
    change('Batch Window', '6')
    routes[writeNotifications] = { success: true }
    await act(async () => { click('Save') })
    expect(toast(/Saved settings could not be confirmed/)).toBeTruthy()
    expect(input('Batch Window').value).toBe('6')
  })
})

describe('backup list refreshes', () => {
  it('keeps backup success and writer restart warnings visible together', async () => {
    const { routes } = await mount(BackupRestore)
    routes[createBackup] = { success: true, ...backup, warnings: [warning] }
    await act(async () => { click('Create Full Archive') })
    const notice = toast(/Backup created:/)
    expect(notice.className).toMatch(/yellow/)
    expect(notice.textContent).toContain(warning)
    expect(notice.textContent).toContain('Check engine status')
    expect(button('Create Full Archive').disabled).toBe(false)
  })

  it('shows writer restart warnings when backup creation also fails', async () => {
    const { routes } = await mount(BackupRestore)
    routes[createBackup] = Response.json({ success: false, error: 'Synthetic archive failure', warnings: [warning] }, { status: 500 })
    await act(async () => { click('Create Full Archive') })
    const notice = toast(/Backup failed: Synthetic archive failure/)
    expect(notice.textContent).toContain(warning)
    expect(notice.textContent).toContain('Check engine status')
  })

  it('keeps a dirty settings draft when creating a backup updates the list', async () => {
    const { routes } = await mount(BackupRestore)
    change('Max Backups', '9')
    routes[createBackup] = backup
    const read = Promise.withResolvers()
    routes[readBackups] = () => read.promise
    await act(async () => { click('Create Full Archive') })
    await act(async () => { read.resolve(backupList([backup])) })
    expect(input('Max Backups').value).toBe('9')
    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByText(backup.filename)).toBeTruthy()
    expect(toast(/Backup created:/)).toBeTruthy()
  })

  it('updates lists from an earlier read without replacing a later authoritative save', async () => {
    const { routes, calls } = await mount(BackupRestore)
    routes[createBackup] = backup
    const read = Promise.withResolvers()
    routes[readBackups] = () => read.promise
    await act(async () => { click('Create Full Archive') })
    expect(calls.filter(request => request.method === 'GET')).toHaveLength(2)
    change('Max Backups', '9')
    routes[writeBackups] = { success: true, config: { ...backupConfig, maxBackups: 9 } }
    await act(async () => { click('Save Settings') })
    await act(async () => { read.resolve(backupList([backup])) })
    expect(input('Max Backups').value).toBe('9')
    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByText(backup.filename)).toBeTruthy()
    expect(toast('Settings saved.')).toBeTruthy()
  })

  it('an earlier list read cannot replace a later save, and the save re-reads the lists', async () => {
    const { routes, calls } = await mount(BackupRestore)
    routes[createBackup] = backup
    const stale = Promise.withResolvers()
    routes[readBackups] = () => stale.promise
    await act(async () => { click('Create Full Archive') })
    change('Max Backups', '9')
    fireEvent.blur(input('Max Backups'))
    const savedConfig = { ...backupConfig, maxBackups: 9 }
    routes[writeBackups] = { success: true, config: savedConfig }
    routes[readBackups] = { config: savedConfig, backups: [backup], fundStateBackups: [] }
    await act(async () => { click('Save Settings') })
    await act(async () => { stale.resolve(backupList()) })
    expect(input('Max Backups').value).toBe('9')
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    expect(screen.getByText(backup.filename)).toBeTruthy()
    expect(calls.filter(request => request.method === 'GET')).toHaveLength(3)
  })

  it('Max Backups accepts and saves 100', async () => {
    const { routes, calls } = await mount(BackupRestore)
    change('Max Backups', '100')
    fireEvent.blur(input('Max Backups'))
    expect(input('Max Backups').value).toBe('100')
    expect(input('Max Backups').max).toBe('')
    routes[writeBackups] = { success: true, config: { ...backupConfig, maxBackups: 100 } }
    await act(async () => { click('Save Settings') })
    expect((await calls.find(request => request.method === 'PUT').json()).maxBackups).toBe(100)
    expect(input('Max Backups').value).toBe('100')
  })

  it('a stored 60 Max Backups survives an unrelated edit', async () => {
    const { routes, calls } = await mount(BackupRestore, { [readBackups]: { ...backupList(), config: { ...backupConfig, maxBackups: 60 } } })
    expect(input('Max Backups').value).toBe('60')
    fireEvent.click(screen.getByLabelText(/Include price cache files/))
    routes[writeBackups] = { success: true, config: { ...backupConfig, maxBackups: 60, includePriceCache: true } }
    await act(async () => { click('Save Settings') })
    const body = await calls.find(request => request.method === 'PUT').json()
    expect(body.maxBackups).toBe(60)
    expect(body.includePriceCache).toBe(true)
    expect(input('Max Backups').value).toBe('60')
  })

  it('keeps unsaved retention while deleting a backup refreshes the archive list', async () => {
    const { routes } = await mount(BackupRestore, { [readBackups]: backupList([backup]) })
    change('Max Backups', '9')
    fireEvent.click(screen.getByRole('tab', { name: /Full Archives/ }))
    click('Delete fixture.zip')
    routes['DELETE /api/backups/fixture.zip'] = { success: true }
    // The row is dropped locally; a file only the re-read lists proves the refresh.
    routes[readBackups] = backupList([{ ...backup, filename: 'newer.zip' }])
    await act(async () => { click('Delete Backup') })
    expect(await screen.findByText('newer.zip')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText(backup.filename)).toBeNull())
    expect(toast('Deleted fixture.zip')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Delete fixture.zip' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    expect(input('Max Backups').value).toBe('9')
  })

  it('keeps the draft and action result when list refresh fails', async () => {
    const { routes } = await mount(BackupRestore)
    change('Max Backups', '9')
    routes[createBackup] = backup
    routes[readBackups] = new Response(null, { status: 503 })
    await act(async () => { click('Create Full Archive') })
    expect(input('Max Backups').value).toBe('9')
    expect(toast(/Backup created:/)).toBeTruthy()
    expect(screen.getByText(/Backup list may be out of date: Failed to load backups: the server is temporarily unavailable/)).toBeTruthy()
  })
})
