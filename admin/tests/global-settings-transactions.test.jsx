import React from 'react'
import { TransformStream } from 'node:stream/web'
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import BackupRestore from '../src/components/BackupRestore'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

afterEach(cleanup)

HTMLDialogElement.prototype.showModal ??= function () { this.open = true }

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
  return { routes, calls: api.calls }
}

for (const [Page, writeRoute, label, save, before, after, edited] of [
  [NotificationsConfig, writeNotifications, 'Batch Window', 'Save', '5', '5.5', '6'],
  [BackupRestore, writeBackups, 'Max Backups', 'Save Settings', '7', '8', '9'],
]) describe(`${Page.name} owned settings transaction (#948)`, () => {
  it('synchronously blocks duplicate saves and edits until the write and reconciliation settle', async () => {
    const { routes, calls } = await mount(Page)
    const write = Promise.withResolvers()
    const read = Promise.withResolvers()
    routes[writeRoute] = () => write.promise
    if (Page === NotificationsConfig) routes[readNotifications] = () => read.promise
    const submit = button(save)
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(calls.filter(request => request.method === 'PUT')).toHaveLength(1)
    expect(locked(label)).toBe(true)
    expect(input(label).value).toBe(before)
    if (Page === NotificationsConfig) {
      await act(async () => { write.resolve({ success: true }) })
      expect(locked(label)).toBe(true)
      expect(button('Saving...').disabled).toBe(true)
      await act(async () => { read.resolve({ ...notificationConfig, rateLimitMs: 5500 }) })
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
      .toBe(Page === NotificationsConfig ? Number(before) * 1000 : Number(before))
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

describe('notification reconciliation and token ownership', () => {
  it('clears only a successfully saved token, retains a masked display and releases controls on readback failure', async () => {
    const { routes } = await mount(NotificationsConfig)
    change('Bot Token', 'synthetic-new-token')
    routes[writeNotifications] = { success: true }
    routes[readNotifications] = new Response(null, { status: 503 })
    await act(async () => { click('Save') })
    expect(input('Bot Token').value).toBe('')
    expect(input('Bot Token').placeholder).toBe('••••••••')
    expect(locked('Bot Token')).toBe(false)
    expect(toast('Settings saved.')).toBeTruthy()
    expect(screen.getByText(/Settings may be out of date: Failed to load notifications config \(HTTP 503\)/)).toBeTruthy()
    const read = Promise.withResolvers()
    routes[readNotifications] = () => read.promise
    click('Refresh')
    change('Batch Window', '6')
    change('Bot Token', 'synthetic-next-token')
    await act(async () => { read.resolve(notificationConfig) })
    expect(input('Batch Window').value).toBe('6')
    expect(input('Bot Token').value).toBe('synthetic-next-token')
  })

  it('ignores an older read and never sends a stored mask in the next save', async () => {
    const { routes, calls } = await mount(NotificationsConfig)
    routes[writeNotifications] = { success: true }
    routes[readNotifications] = new Response(null, { status: 503 })
    await act(async () => { click('Save') })
    const stale = Promise.withResolvers()
    routes[readNotifications] = () => stale.promise
    click('Refresh')
    change('Batch Window', '6')
    routes[readNotifications] = { ...notificationConfig, rateLimitMs: 6000 }
    await act(async () => { click('Save') })
    await act(async () => { stale.resolve(notificationConfig) })
    expect(input('Batch Window').value).toBe('6')
    expect((await calls.filter(request => request.method === 'PUT').at(-1).json()).telegram).not.toHaveProperty('botToken')
  })

  it('shows a network readback failure separately from the successful save', async () => {
    const { routes } = await mount(NotificationsConfig)
    routes[writeNotifications] = { success: true }
    routes[readNotifications] = () => { throw new Error('Synthetic refresh failure') }
    await act(async () => { click('Save') })
    expect(locked('Batch Window')).toBe(false)
    expect(toast('Settings saved.')).toBeTruthy()
    expect(screen.getByText(/Settings may be out of date: Synthetic refresh failure/)).toBeTruthy()
  })
})

describe('backup list refreshes', () => {
  it('keeps backup success and writer restart warnings visible together', async () => {
    const { routes } = await mount(BackupRestore)
    routes[createBackup] = { success: true, ...backup, warnings: [warning] }
    await act(async () => { click('Create Backup Now') })
    const notice = toast(/Backup created:/)
    expect(notice.className).toMatch(/yellow/)
    expect(notice.textContent).toContain(warning)
    expect(notice.textContent).toContain('Check engine status')
    expect(button('Create Backup Now').disabled).toBe(false)
  })

  it('shows writer restart warnings when backup creation also fails', async () => {
    const { routes } = await mount(BackupRestore)
    routes[createBackup] = Response.json({ success: false, error: 'Synthetic archive failure', warnings: [warning] }, { status: 500 })
    await act(async () => { click('Create Backup Now') })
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
    await act(async () => { click('Create Backup Now') })
    await act(async () => { read.resolve(backupList([backup])) })
    expect(input('Max Backups').value).toBe('9')
    expect(screen.getByText(backup.filename)).toBeTruthy()
    expect(toast(/Backup created:/)).toBeTruthy()
  })

  it('updates lists from an earlier read without replacing a later authoritative save', async () => {
    const { routes, calls } = await mount(BackupRestore)
    routes[createBackup] = backup
    const read = Promise.withResolvers()
    routes[readBackups] = () => read.promise
    await act(async () => { click('Create Backup Now') })
    expect(calls.filter(request => request.method === 'GET')).toHaveLength(2)
    change('Max Backups', '9')
    routes[writeBackups] = { success: true, config: { ...backupConfig, maxBackups: 9 } }
    await act(async () => { click('Save Settings') })
    await act(async () => { read.resolve(backupList([backup])) })
    expect(input('Max Backups').value).toBe('9')
    expect(screen.getByText(backup.filename)).toBeTruthy()
    expect(toast('Settings saved.')).toBeTruthy()
  })

  it('keeps unsaved retention while deleting a backup refreshes the archive list', async () => {
    const { routes } = await mount(BackupRestore, { [readBackups]: backupList([backup]) })
    change('Max Backups', '9')
    click('Delete')
    routes['DELETE /api/backups/fixture.zip'] = { success: true }
    routes[readBackups] = backupList()
    await act(async () => { click('Delete Backup') })
    await waitFor(() => expect(screen.queryByText(backup.filename)).toBeNull())
    expect(input('Max Backups').value).toBe('9')
    expect(toast('Deleted fixture.zip')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Delete', exact: true })).toBeNull()
  })

  it('keeps the draft and action result when list refresh fails', async () => {
    const { routes } = await mount(BackupRestore)
    change('Max Backups', '9')
    routes[createBackup] = backup
    routes[readBackups] = new Response(null, { status: 503 })
    await act(async () => { click('Create Backup Now') })
    expect(input('Max Backups').value).toBe('9')
    expect(toast(/Backup created:/)).toBeTruthy()
    expect(screen.getByText(/Backup list may be out of date: Failed to load backups \(HTTP 503\)/)).toBeTruthy()
  })
})
