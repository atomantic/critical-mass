import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import KeysConfig from '../src/components/KeysConfig'
import NotificationsConfig from '../src/components/NotificationsConfig'
import BackupRestore from '../src/components/BackupRestore'
import { BrowserRouter, Link } from '../src/lib/router'
import AIProviders from '../src/components/ai/Providers'
import { mockApi } from './fixtures/vitestApi'


// jsdom does not implement <dialog> modality; the provider form relies on it.


const ok = body => Response.json(body)

describe('KeysConfig Test Connection', () => {
  it('tests a complete draft without overwriting stored keys', async () => {
    mockApi({
      'GET /api/gemini/keys': { configured: true, fields: {} },
      'POST /api/gemini/test-connection': { success: true },
    })
    render(<KeysConfig exchange="gemini" funds={[]} />)
    const test = await screen.findByRole('button', { name: 'Test Connection' })
    expect(test.disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'new-api-key' } })
    expect(test.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('API Secret'), { target: { value: 'new-api-secret' } })
    expect(test.disabled).toBe(false)
    fireEvent.click(test)
    expect(JSON.parse(fetch.mock.calls.find(([, request]) => request.method === 'POST')[1].body)).toEqual({
      keys: { apiKey: 'new-api-key', apiSecret: 'new-api-secret' },
    })
    expect(fetch.mock.calls.some(([, request]) => request.method === 'PUT')).toBe(false)
  })

  it('drops a result that lands after the keys on screen changed', async () => {
    let finishTest
    mockApi(['GET /api/gemini/keys', 'POST /api/gemini/test-connection'], url => {
      if (!url.endsWith('/test-connection')) return Promise.resolve(ok({ configured: true, fields: {} }))
      const { promise, resolve } = Promise.withResolvers()
      finishTest = () => resolve(ok({ success: true, balance: { available: 1 } }))
      return promise
    })
    render(<KeysConfig exchange="gemini" funds={[]} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Test Connection' }))
    await waitFor(() => expect(finishTest).toBeTypeOf('function'))

    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'new-key' } })
    finishTest()
    await screen.findByRole('button', { name: 'Test Connection' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(screen.queryByText(/Connected to Gemini/)).toBeNull()
  })

  it.each([
    ['Gemini text and password inputs', 'gemini', [['API Key', 'new-key'], ['API Secret', 'new-secret']]],
    ['Coinbase text input and private-key textarea', 'coinbase', [['API Key Name', 'new-name'], ['Private Key', 'new-private-key']]],
    ['Crypto.com text and password inputs', 'cryptocom', [['API Key', 'new-key'], ['API Secret', 'new-secret']]],
  ])('locks %s through save and metadata refresh', async (_name, exchange, values) => {
    const inputFor = label => screen.getByLabelText(label === 'API Key' ? /^API Key/ : label === 'API Secret' ? /^API Secret/ : label)
    const saveButton = () => screen.getByRole('button', { name: /^(Save Keys|Saving\.\.\.)$/ })
    let finishSave
    let finishRefresh
    let keyReads = 0
    const fetchMock = vi.fn((url, options) => {
      if (options?.method === 'PUT') {
        const { promise, resolve } = Promise.withResolvers()
        finishSave = () => resolve(ok({}))
        return promise
      }
      if (url === `/api/${exchange}/keys` && ++keyReads > 1) {
        const { promise, resolve } = Promise.withResolvers()
        finishRefresh = () => resolve(ok({ configured: true, fields: { apiKey: true } }))
        return promise
      }
      return Promise.resolve(ok({ configured: true, fields: { apiKey: true } }))
    })
    mockApi([
      'GET /api/coinbase/keys',
      'GET /api/cryptocom/keys',
      'GET /api/gemini/keys',
      'PUT /api/coinbase/keys',
      'PUT /api/cryptocom/keys',
      'PUT /api/gemini/keys',
    ], fetchMock)
    render(<KeysConfig exchange={exchange} funds={[]} />)
    await screen.findByRole('button', { name: 'Test Connection' })
    if (exchange === 'coinbase') fireEvent.click(screen.getByRole('button', { name: 'Show Secrets' }))

    for (const [label, value] of values) fireEvent.change(inputFor(label), { target: { value } })
    const save = saveButton()
    fireEvent.click(save)
    await waitFor(() => expect(finishSave).toBeTypeOf('function'))

    for (const [label] of values) expect(inputFor(label).disabled).toBe(true)
    expect(save.getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('button', { name: 'Delete Keys' }).disabled).toBe(true)
    // The busy button ignores activation; the ref also rejects
    // same-turn re-entry before React commits the state update.
    fireEvent.click(save)
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1)
    fireEvent.change(inputFor(values[0][0]), { target: { value: 'later-edit' } })
    expect(inputFor(values[0][0]).value).toBe(values[0][1])

    finishSave()
    await waitFor(() => expect(finishRefresh).toBeTypeOf('function'))
    for (const [label] of values) expect(inputFor(label).disabled).toBe(true)
    expect(saveButton().getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('button', { name: 'Delete Keys' }).disabled).toBe(true)
    for (const [label] of values) expect(inputFor(label).value).toBe(values.find(([candidate]) => candidate === label)[1])

    finishRefresh()
    await waitFor(() => expect(inputFor(values[0][0]).disabled).toBe(false))
    for (const [label] of values) expect(inputFor(label).value).toBe('')
  })

  it('lets the Coinbase PEM be pasted immediately and only masks it until Show Secrets', async () => {
    mockApi(['GET /api/coinbase/keys'], async () => ok({ configured: false, fields: {} }))
    render(<KeysConfig exchange="coinbase" />)
    const key = await screen.findByLabelText('Private Key')
    expect(key.readOnly).toBe(false)

    const draft = '-----BEGIN EC PRIVATE KEY-----\nexample\n-----END EC PRIVATE KEY-----'
    fireEvent.change(key, { target: { value: draft } })
    expect(key.value).toBe(draft)
    fireEvent.click(screen.getByRole('button', { name: 'Show Secrets' }))
    expect(key.value).toBe(draft)
    expect(key.readOnly).toBe(false)
  })

  it('retains credentials and allows retry when save fails', async () => {
    mockApi(['GET /api/gemini/keys', 'PUT /api/gemini/keys'], async (_url, options) => options?.method === 'PUT'
      ? Response.json({ error: 'Rejected' }, { status: 400 })
      : ok({ configured: false, fields: {} }))
    render(<KeysConfig exchange="gemini" funds={[]} />)
    await screen.findByRole('button', { name: 'Test Connection' })
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'retry-key' } })
    fireEvent.change(screen.getByLabelText('API Secret'), { target: { value: 'retry-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

    await screen.findByText(/Rejected/)
    expect(screen.getByLabelText('API Key').value).toBe('retry-key')
    expect(screen.getByLabelText('API Secret').value).toBe('retry-secret')
    expect(screen.getByRole('button', { name: 'Save Keys' }).disabled).toBe(false)
  })
})

describe('NotificationsConfig', () => {
  const savedConfig = () => ({
    enabled: true,
    telegram: { botToken: '••••••••', chatId: '12345' },
    events: { error: true },
    rateLimitMs: 1000,
    dailySummaryHour: 8,
    quietHours: { enabled: false, start: 23, end: 7 },
  })

  it('lets operators clear and replace an hour without resetting the saved value', async () => {
    mockApi(['GET /api/notifications/config', 'GET /api/notifications/stats'], async () => ok(savedConfig()))
    render(<NotificationsConfig />)
    const hour = await screen.findByRole('spinbutton', { name: 'Daily Summary Hour' })
    fireEvent.change(hour, { target: { value: '' } })
    expect(hour.value).toBe('')
    fireEvent.blur(hour)
    expect(hour.value).toBe('8')

    fireEvent.change(hour, { target: { value: '' } })
    fireEvent.change(hour, { target: { value: '0' } })
    fireEvent.blur(hour)
    expect(hour.value).toBe('0')
  })

  it('keeps the configured-token hint after a rejected save and can test a draft chat ID with the saved token', async () => {
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
      'PUT /api/notifications/config',
      'POST /api/notifications/test',
    ], async (url, options) => {
      if (url === '/api/notifications/config' && options?.method === 'PUT') {
        return Response.json({ errors: ['chatId is invalid'] }, { status: 400 })
      }
      if (url === '/api/notifications/config') return ok(savedConfig())
      return ok({ isRunning: true })
    })
    render(<NotificationsConfig />)
    expect(await screen.findByText('Token configured (masked). Enter a new value to change.')).toBeTruthy()
    const sendTest = screen.getByRole('button', { name: 'Send Test' })
    expect(sendTest.disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('Chat ID'), { target: { value: 'not-a-chat' } })
    expect(sendTest.disabled).toBe(false)
    fireEvent.click(sendTest)
    const testBody = JSON.parse(fetch.mock.calls.find(([, request]) => request.method === 'POST')[1].body)
    expect(testBody).toEqual({ telegram: { chatId: 'not-a-chat' } })
    expect(fetch.mock.calls.some(([, request]) => request.method === 'PUT')).toBe(false)
    await waitFor(() => expect(sendTest.disabled).toBe(false))

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('chatId is invalid')).toBeTruthy()
    expect(screen.getByText('Token configured (masked). Enter a new value to change.')).toBeTruthy()
    const body = JSON.parse(fetch.mock.calls.find(([, options]) => options?.method === 'PUT')[1].body)
    expect(body.telegram).toEqual({ chatId: 'not-a-chat' })
  })

  // A server that applies token writes, so the reply shows what a save left stored.
  const mountTokenServer = async () => {
    let stored = savedConfig()
    const fetchMock = vi.fn(async (url, options) => {
      if (options?.method === 'PUT') {
        const { telegram } = JSON.parse(options.body)
        stored = { ...stored, telegram: { ...stored.telegram, ...telegram } }
        return ok({ success: true, config: stored })
      }
      return ok(url === '/api/notifications/config' ? stored : { isRunning: true })
    })
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
      'PUT /api/notifications/config',
    ], fetchMock)
    render(<NotificationsConfig />)
    await screen.findByRole('button', { name: 'Clear token' })
    return () => fetchMock.mock.calls
      .filter(([, options]) => options?.method === 'PUT')
      .map(([, options]) => JSON.parse(options.body))
  }
  const clearToken = () => fireEvent.click(screen.getByRole('button', { name: 'Clear token' }))

  it('stages a token removal, erases it on save and then shows it as unconfigured', async () => {
    const puts = await mountTokenServer()
    const field = screen.getByLabelText('Bot Token')
    const sendTest = screen.getByRole('button', { name: 'Send Test' })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

    clearToken()
    expect(document.activeElement).toBe(field)
    expect(screen.queryByRole('button', { name: 'Clear token' })).toBeNull()
    expect(screen.getByText('The saved token will be erased when you save. Discard to keep it.')).toBeTruthy()
    expect(field.placeholder).toBe('Enter bot token from @BotFather')
    expect(sendTest.disabled).toBe(true)
    expect(puts()).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    const [body] = puts()
    expect(body.telegram).toEqual({ botToken: '', chatId: '12345' })
    expect(body).not.toHaveProperty('clearToken')
    expect(body).not.toHaveProperty('rawToken')
    expect(screen.queryByRole('button', { name: 'Clear token' })).toBeNull()
    expect(screen.queryByText(/will be erased|Token configured/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(sendTest.disabled).toBe(true)
  })

  it('cancels a staged token removal on Discard without writing to the server', async () => {
    const puts = await mountTokenServer()
    clearToken()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))

    expect(screen.getByRole('button', { name: 'Clear token' })).toBeTruthy()
    expect(screen.getByText('Token configured (masked). Enter a new value to change.')).toBeTruthy()
    expect(screen.getByLabelText('Bot Token').placeholder).toBe('••••••••')
    expect(screen.getByRole('button', { name: 'Send Test' }).disabled).toBe(false)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(puts()).toEqual([])
  })

  it('lets a newly typed token supersede a staged removal', async () => {
    const puts = await mountTokenServer()
    clearToken()
    const field = screen.getByLabelText('Bot Token')
    fireEvent.change(field, { target: { value: 'synthetic-new-token' } })
    expect(screen.getByRole('button', { name: 'Send Test' }).disabled).toBe(false)
    // Deleting the typed text returns to the saved token, not to the removal.
    fireEvent.change(field, { target: { value: '' } })
    expect(screen.getByRole('button', { name: 'Clear token' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

    clearToken()
    fireEvent.change(field, { target: { value: 'synthetic-new-token' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    expect(puts()[0].telegram.botToken).toBe('synthetic-new-token')
  })

  it('saves Buy Filled without echoing retired event settings', async () => {
    const config = { ...savedConfig(), events: { buy_filled: true, entry_filled: true, depth_pause: false } }
    const fetchMock = vi.fn(async (url, options) => {
      if (options?.method === 'PUT') return ok({ success: true, config: { ...config, events: { ...config.events, buy_filled: false } } })
      return ok(url === '/api/notifications/config' ? config : { isRunning: true })
    })
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
      'PUT /api/notifications/config',
    ], fetchMock)
    render(<NotificationsConfig />)

    const buyFilled = await screen.findByRole('checkbox', { name: 'Buy Filled' })
    expect(buyFilled.checked).toBe(true)
    expect(screen.queryByRole('checkbox', { name: 'Entry Filled' })).toBeNull()
    fireEvent.click(buyFilled)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    const [, request] = fetchMock.mock.calls.find(([url, options]) => url === '/api/notifications/config' && options?.method === 'PUT')
    expect(JSON.parse(request.body).events).toEqual({ buy_filled: false })
  })

  it('shows error when Send Test returns HTTP 200 with success: false', async () => {
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
      'POST /api/notifications/test',
    ], async (url, options) => {
      if (url === '/api/notifications/test' && options?.method === 'POST') {
        return Response.json({ success: false, error: 'Telegram bot blocked by user' })
      }
      if (url === '/api/notifications/config') return ok(savedConfig())
      return ok({ isRunning: true })
    })
    render(<NotificationsConfig />)
    const sendTest = await screen.findByRole('button', { name: 'Send Test' })
    expect(sendTest.disabled).toBe(false)

    fireEvent.click(sendTest)
    expect(await screen.findByText('Test failed: Telegram bot blocked by user')).toBeTruthy()
  })

  it('preserves out-of-range hours without clamping, shows inline range errors, and disables Save until fixed', async () => {
    mockApi(['GET /api/notifications/config', 'GET /api/notifications/stats'], async url => (
      ok(url === '/api/notifications/config' ? { ...savedConfig(), quietHours: { enabled: true, start: 23, end: 7 } } : { isRunning: true })
    ))
    render(<NotificationsConfig />)
    const summaryHour = await screen.findByRole('spinbutton', { name: 'Daily Summary Hour' })
    const startHour = screen.getByRole('spinbutton', { name: 'Start Hour' })

    fireEvent.change(summaryHour, { target: { value: '25' } })
    fireEvent.blur(summaryHour)
    const save = screen.getByRole('button', { name: 'Save' })
    const discard = screen.getByRole('button', { name: 'Discard' })
    expect(summaryHour.value).toBe('25')
    expect(summaryHour.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('Enter a whole number from 0 to 23.')).toBeTruthy()
    expect(save.disabled).toBe(true)
    expect(discard.disabled).toBe(false)

    fireEvent.change(startHour, { target: { value: '-1' } })
    fireEvent.blur(startHour)
    expect(startHour.value).toBe('-1')
    expect(startHour.getAttribute('aria-invalid')).toBe('true')
    expect(save.disabled).toBe(true)

    fireEvent.change(summaryHour, { target: { value: '12' } })
    fireEvent.change(startHour, { target: { value: '22' } })
    expect(summaryHour.getAttribute('aria-invalid')).toBeNull()
    expect(startHour.getAttribute('aria-invalid')).toBeNull()
    expect(save.disabled).toBe(false)
  })

  it('restores valid baseline quiet hours when toggling Quiet Hours off after an invalid hour edit', async () => {
    const initial = { ...savedConfig(), quietHours: { enabled: true, start: 23, end: 7 } }
    const fetchMock = vi.fn(async (url, options) => {
      if (options?.method === 'PUT') return ok({ success: true, config: JSON.parse(options.body) })
      return ok(url === '/api/notifications/config' ? initial : { isRunning: true })
    })
    mockApi([
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
      'PUT /api/notifications/config',
    ], fetchMock)
    render(<NotificationsConfig />)

    const startHour = await screen.findByRole('spinbutton', { name: 'Start Hour' })
    fireEvent.change(startHour, { target: { value: '25' } })
    fireEvent.blur(startHour)
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true)

    fireEvent.click(screen.getByRole('switch', { name: 'Quiet Hours' }))
    const save = screen.getByRole('button', { name: 'Save' })
    expect(save.disabled).toBe(false)
    fireEvent.click(save)

    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    const [, request] = fetchMock.mock.calls.find(([url, options]) => url === '/api/notifications/config' && options?.method === 'PUT')
    expect(JSON.parse(request.body).quietHours).toEqual({ enabled: false, start: 23, end: 7 })
  })
})

describe('BackupRestore validation', () => {
  it('preserves out-of-range retention counts without clamping, shows inline errors, and disables Save Settings', async () => {
    mockApi(['GET /api/backups'], async () => ok({
      config: { enabled: true, intervalMs: 86400000, maxBackups: 7, fundStateIntervalMs: 3600000, fundStateMaxBackups: 24, includePriceCache: false },
      backups: [],
      fundStateBackups: [],
    }))
    render(<BackupRestore />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }))
    const maxBackups = await screen.findByLabelText('Max Backups')
    const snapshots = screen.getByLabelText('Fund-State Snapshots')

    fireEvent.change(maxBackups, { target: { value: '0' } })
    fireEvent.blur(maxBackups)
    const save = screen.getByRole('button', { name: 'Save Settings' })
    const discard = screen.getByRole('button', { name: 'Discard' })
    expect(maxBackups.value).toBe('0')
    expect(maxBackups.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('Enter a whole number of at least 1.')).toBeTruthy()
    expect(save.disabled).toBe(true)
    expect(discard.disabled).toBe(false)

    fireEvent.change(snapshots, { target: { value: '-2' } })
    fireEvent.blur(snapshots)
    expect(snapshots.value).toBe('-2')
    expect(snapshots.getAttribute('aria-invalid')).toBe('true')

    fireEvent.change(maxBackups, { target: { value: '10' } })
    fireEvent.change(snapshots, { target: { value: '12' } })
    expect(maxBackups.getAttribute('aria-invalid')).toBeNull()
    expect(snapshots.getAttribute('aria-invalid')).toBeNull()
    expect(save.disabled).toBe(false)
  })
})

describe('settings navigation guard', () => {
  it.each([
    [NotificationsConfig, '/api/notifications/config', { telegram: { chatId: '123' }, quietHours: { enabled: false }, events: {} }, 'Chat ID', '456', '123'],
    [BackupRestore, '/api/backups', { config: { maxBackups: 7 }, backups: [], fundStateBackups: [] }, 'Max Backups', '9', '7'],
  ])('guards edits and lets the operator discard from %s', async (Page, endpoint, settings, label, edit, saved) => {
    mockApi([
      'GET /api/backups',
      'GET /api/notifications/config',
      'GET /api/notifications/stats',
    ], async url => ok(url === endpoint ? settings : {}))
    render(<BrowserRouter><Link to="/other-settings">Other settings</Link><Page /></BrowserRouter>)

    if (Page === BackupRestore) {
      fireEvent.click(await screen.findByRole('tab', { name: 'Settings' }))
    }
    const field = await screen.findByLabelText(label)
    fireEvent.change(field, { target: { value: edit } })
    fireEvent.blur(field)
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('link', { name: 'Other settings' }))
    expect(await screen.findByText('Discard Unsaved Changes?')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
    expect(field.value).toBe(edit)
    fireEvent.click(screen.getByRole('button', { name: 'Discard', exact: true }))
    expect(field.value).toBe(saved)
    expect(screen.queryByText('Unsaved changes')).toBeNull()
  })
})

describe('AI provider form', () => {
  it('keeps the same default-model input while typing', async () => {
    mockApi(['GET /api/providers'], async url => {
      if (url === '/api/providers') return ok({ providers: [], activeProvider: null })
      return ok({ runs: [] })
    })
    render(<AIProviders />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))

    const defaultModel = screen.getByLabelText('Default Model')
    fireEvent.change(defaultModel, { target: { value: 'model-a' } })
    expect(screen.getByLabelText('Default Model')).toBe(defaultModel)
    expect(defaultModel.value).toBe('model-a')
  })
})
