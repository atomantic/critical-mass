import React from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import ExchangeKeysPage from '../src/components/ExchangeKeysPage'
import Providers from '../src/components/ai/Providers'
import AggressivenessPresets from '../src/components/AggressivenessPresets'
import OperatorLogin from '../src/components/OperatorLogin'
import KeysConfig from '../src/components/KeysConfig'
import NotificationsConfig from '../src/components/NotificationsConfig'
import BackupRestore from '../src/components/BackupRestore'
import ConfigEditor from '../src/components/ConfigEditor'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { renderWithToasts } from './renderWithToasts'
import { formatSecretTransition, resolveNotificationTokenDraft } from '../src/utils/settingsDiff.mjs'

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  window.history.replaceState({}, '', '/')
})

describe('SettingsPageLayout shell unification', () => {
  it('renders ExchangeKeysPage inside SettingsPageLayout with WorkspaceTabs router links, query preservation, and keyboard navigation', async () => {
    mockApi([
      'GET /api/coinbase/keys',
      'GET /api/gemini/keys',
      'GET /api/cryptocom/keys',
    ], async (url) => {
      if (url.includes('/gemini/')) {
        return jsonReply({ configured: true, fields: { apiKey: { configured: true, masked: '****1234' } } })
      }
      return jsonReply({ configured: false, fields: {} })
    })

    window.history.replaceState({}, '', '/keys/coinbase?from=fund&exchange=coinbase&pair=BTC-USDC')
    const { container } = renderWithToasts(
      <BrowserRouter>
        <ExchangeKeysPage funds={[]} />
      </BrowserRouter>,
    )

    expect(screen.getByRole('heading', { level: 1, name: 'Exchange Keys' })).toBeTruthy()
    expect(container.querySelector('.border-b.border-gray-800')).toBeTruthy()

    const nav = screen.getByRole('navigation', { name: 'Exchanges' })
    const coinbaseLink = within(nav).getByRole('link', { name: /Coinbase/ })
    const geminiLink = within(nav).getByRole('link', { name: /Gemini/ })
    const cryptocomLink = within(nav).getByRole('link', { name: /Crypto\.com/ })

    expect(coinbaseLink.getAttribute('aria-current')).toBe('page')
    expect(geminiLink.getAttribute('href')).toBe('/keys/gemini?from=fund&exchange=coinbase&pair=BTC-USDC')
    expect(cryptocomLink.getAttribute('href')).toBe('/keys/cryptocom?from=fund&exchange=coinbase&pair=BTC-USDC')

    // Wait for Gemini configured status badge to resolve
    expect(await within(geminiLink).findByText('Configured')).toBeTruthy()

    // Arrow key navigation moves focus across link tabs
    coinbaseLink.focus()
    fireEvent.keyDown(coinbaseLink, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(geminiLink)
    fireEvent.keyDown(geminiLink, { key: 'End' })
    expect(document.activeElement).toBe(cryptocomLink)
    fireEvent.keyDown(cryptocomLink, { key: 'Home' })
    expect(document.activeElement).toBe(coinbaseLink)
  })

  it('wraps ai/Providers in SettingsPageLayout and uses StatusBadge for sample providers', async () => {
    mockApi({
      'GET /api/providers': {
        activeProvider: null,
        providers: [],
      },
      'GET /api/providers/samples': {
        providers: [
          {
            id: 'openai-sample',
            name: 'OpenAI Sample',
            type: 'api',
            endpoint: 'https://api.openai.com/v1',
            defaultModel: 'gpt-4o',
          },
        ],
      },
    })

    const { container } = renderWithToasts(<Providers />)
    const loadSamplesBtn = await screen.findByRole('button', { name: 'Load Samples' })
    fireEvent.click(loadSamplesBtn)

    expect(await screen.findByText('OpenAI Sample')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: 'AI Providers' })).toBeTruthy()
    expect(container.querySelector('.border-b.border-gray-800')).toBeTruthy()

    const typeBadge = screen.getByText('API')
    expect(typeBadge.className).toContain('bg-purple-600/50')
    expect(typeBadge.className).toContain('forced-colors:border-[CanvasText]')
    expect(typeBadge.className).not.toContain('bg-purple-500/20')
  })

  it('wraps AggressivenessPresets in SettingsPageLayout without a duplicate section heading and renders sticky SaveBar when dirty', async () => {
    mockApi({
      'GET /api/presets/aggressiveness': {
        presets: {
          conservative: { kFactor: 0.8, gridWidth: 0.05 },
          moderate: { kFactor: 1.0, gridWidth: 0.05 },
          aggressive: { kFactor: 1.2, gridWidth: 0.05 },
          maximum: { kFactor: 1.4, gridWidth: 0.05 },
        },
      },
    })

    const { container } = renderWithToasts(<AggressivenessPresets />)
    expect(await screen.findByText('These presets are shared across all regime funds.')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: 'Aggressiveness Presets' })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 2, name: 'Global Aggressiveness Presets' })).toBeNull()
    expect(container.querySelector('.border-b.border-gray-800')).toBeTruthy()

    const kInput = container.querySelector('input')
    expect(kInput).toBeTruthy()
    fireEvent.change(kInput, { target: { value: '0.9' } })
    expect(await screen.findByRole('button', { name: 'Save Presets' })).toBeTruthy()
  })
})

describe('BrandMark and OperatorLogin', () => {
  it('renders orbital BrandMark SVG and New password (min 8 characters) on bootstrap screen', async () => {
    mockApi({
      'GET /api/auth/session': {
        required: true,
        authenticated: false,
        bootstrapRequired: true,
        bootstrapSecretRequired: false,
      },
    })

    const { container } = render(<OperatorLogin><div>Private</div></OperatorLogin>)
    expect(await screen.findByRole('heading', { name: 'Set up operator access' })).toBeTruthy()
    expect(screen.getByLabelText('New password (min 8 characters)')).toBeTruthy()
    expect(screen.getByText('Critical Mass')).toBeTruthy()
    expect(container.querySelector('svg[aria-hidden="true"]')).toBeTruthy()
    expect(container.textContent).not.toContain('⚛')
  })
})

describe('Dirty section feedback and redacted SaveBar diffs', () => {
  it('redacts secret transitions in formatSecretTransition', () => {
    expect(formatSecretTransition({ hasSaved: false, entered: true, cleared: false })).toEqual({ before: 'Not set', after: 'Entered' })
    expect(formatSecretTransition({ hasSaved: true, entered: true, cleared: false })).toEqual({ before: 'Configured', after: 'Updated' })
    expect(formatSecretTransition({ hasSaved: true, entered: false, cleared: true })).toEqual({ before: 'Configured', after: 'Cleared' })
    expect(formatSecretTransition({ hasSaved: false, entered: false, cleared: false })).toBeNull()
  })

  it('normalizes whitespace-only notification token drafts to no change in resolveNotificationTokenDraft', () => {
    expect(resolveNotificationTokenDraft({ rawToken: '', clearToken: false })).toEqual({
      mode: 'unchanged',
      token: undefined,
      entered: false,
      cleared: false,
    })
    expect(resolveNotificationTokenDraft({ rawToken: '   \t\n ', clearToken: false })).toEqual({
      mode: 'unchanged',
      token: undefined,
      entered: false,
      cleared: false,
    })
    expect(resolveNotificationTokenDraft({ rawToken: '  123456:NEW-TOKEN  ', clearToken: false })).toEqual({
      mode: 'update',
      token: '123456:NEW-TOKEN',
      entered: true,
      cleared: false,
    })
    expect(resolveNotificationTokenDraft({ rawToken: '  ', clearToken: true })).toEqual({
      mode: 'clear',
      token: '',
      entered: false,
      cleared: true,
    })
  })

  it('shows amber border, Modified badge, and redacted SaveBar diff rows in KeysConfig', async () => {
    mockApi({
      'GET /api/coinbase/keys': {
        configured: true,
        fields: {
          name: true,
        },
      },
    })

    const { container } = renderWithToasts(<KeysConfig exchange="coinbase" funds={[]} />)
    const keyNameInput = await screen.findByLabelText(/API Key Name/i)
    const privateKeyInput = screen.getByLabelText(/Private Key/i)

    fireEvent.change(keyNameInput, { target: { value: 'organizations/super-secret-org-key' } })
    fireEvent.change(privateKeyInput, { target: { value: '-----BEGIN EC PRIVATE KEY-----SECRET-----END EC PRIVATE KEY-----' } })

    expect(screen.getByText('Modified')).toBeTruthy()
    expect(container.querySelector('.border-amber-500\\/60')).toBeTruthy()

    const diffButton = screen.getByRole('button', { name: 'View diff' })
    fireEvent.click(diffButton)

    const diffTray = container.querySelector('[data-save-bar-diff]')
    expect(diffTray).toBeTruthy()
    const rows = Array.from(diffTray.querySelectorAll('li'))
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('Coinbase · API Key Name')
    expect(rows[0].textContent).toContain('Configured → Updated')
    expect(rows[1].textContent).toContain('Coinbase · Private Key')
    expect(rows[1].textContent).toContain('Not set → Entered')
    // Raw secret values must never appear in the diff tray
    expect(diffTray.textContent).not.toContain('super-secret-org-key')
    expect(diffTray.textContent).not.toContain('BEGIN EC PRIVATE KEY')
  })

  it('shows per-card Modified markers, redacted Telegram token diff, and sends trimmed token in PUT payload', async () => {
    const putBodies = []
    const baseConfig = {
      enabled: true,
      telegram: {
        botToken: '****1234',
        chatId: '10001',
      },
      rateLimitMs: 5000,
      dailySummaryHour: 8,
      quietHours: { enabled: false, start: 22, end: 7 },
      events: {
        tradeExecuted: true,
        circuitBreaker: true,
        authFailure: true,
        botError: true,
        digest: true,
        driftAlert: true,
      },
    }
    mockApi({
      'GET /api/notifications/config': baseConfig,
      'GET /api/notifications/stats': {
        sent: 0,
        errors: 0,
        queueDepth: 0,
        isRunning: true,
        lastSentAt: null,
      },
      'PUT /api/notifications/config': async (req) => {
        const body = await req.json()
        putBodies.push(body)
        return jsonReply({
          success: true,
          config: { ...baseConfig, ...body, telegram: { ...baseConfig.telegram, ...body.telegram, botToken: '****9999' } },
        })
      },
    })

    const { container } = renderWithToasts(<NotificationsConfig />)
    const tokenInput = await screen.findByLabelText(/Bot Token/i)
    const chatIdInput = screen.getByLabelText(/Chat ID/i)

    fireEvent.change(tokenInput, { target: { value: '  123456:ABCDEF-SECRET-BOT-TOKEN  ' } })
    fireEvent.change(chatIdInput, { target: { value: '99999' } })

    expect(screen.getByText('Modified')).toBeTruthy()
    expect(container.querySelector('.border-amber-500\\/60')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))
    const diffTray = container.querySelector('[data-save-bar-diff]')
    expect(diffTray).toBeTruthy()
    expect(diffTray.textContent).toContain('Connection · Bot Token')
    expect(diffTray.textContent).toContain('Configured → Updated')
    expect(diffTray.textContent).toContain('Connection · Chat ID')
    expect(diffTray.textContent).toContain('10001 → 99999')
    expect(diffTray.textContent).not.toContain('ABCDEF-SECRET-BOT-TOKEN')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(putBodies).toHaveLength(1)
    expect(putBodies[0].telegram).toEqual({
      chatId: '99999',
      botToken: '123456:ABCDEF-SECRET-BOT-TOKEN',
    })
  })

  it('normalizes whitespace-only Telegram botToken drafts to no change in both preview and PUT payload', async () => {
    const putBodies = []
    const baseConfig = {
      enabled: true,
      telegram: {
        botToken: '****1234',
        chatId: '10001',
      },
      rateLimitMs: 5000,
      dailySummaryHour: 8,
      quietHours: { enabled: false, start: 22, end: 7 },
      events: {
        tradeExecuted: true,
      },
    }
    mockApi({
      'GET /api/notifications/config': baseConfig,
      'GET /api/notifications/stats': {
        sent: 0,
        errors: 0,
        queueDepth: 0,
        isRunning: true,
        lastSentAt: null,
      },
      'PUT /api/notifications/config': async (req) => {
        const body = await req.json()
        putBodies.push(body)
        return jsonReply({
          success: true,
          config: { ...baseConfig, ...body, telegram: { ...baseConfig.telegram, ...body.telegram } },
        })
      },
    })

    const { container } = renderWithToasts(<NotificationsConfig />)
    const tokenInput = await screen.findByLabelText(/Bot Token/i)
    const chatIdInput = screen.getByLabelText(/Chat ID/i)

    // Typing whitespace alone does not mark the form dirty or show a SaveBar
    fireEvent.change(tokenInput, { target: { value: ' ' } })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByText('Modified')).toBeNull()

    // Changing Chat ID and also entering whitespace in Bot Token lists ONLY Chat ID in diff
    // and omits telegram.botToken from the PUT payload so the stored token is preserved.
    fireEvent.change(chatIdInput, { target: { value: '99999' } })
    fireEvent.change(tokenInput, { target: { value: ' ' } })

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))
    const diffTray = container.querySelector('[data-save-bar-diff]')
    expect(diffTray).toBeTruthy()
    expect(diffTray.textContent).toContain('Connection · Chat ID')
    expect(diffTray.textContent).toContain('10001 → 99999')
    expect(diffTray.textContent).not.toContain('Bot Token')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(putBodies).toHaveLength(1)
    expect(putBodies[0].telegram).toEqual({ chatId: '99999' })
    expect(putBodies[0].telegram).not.toHaveProperty('botToken')
  })

  it('keeps staged token clear consistent between diff preview and PUT payload even if whitespace is typed', async () => {
    const putBodies = []
    const baseConfig = {
      enabled: true,
      telegram: {
        botToken: '****1234',
        chatId: '10001',
      },
      rateLimitMs: 5000,
      dailySummaryHour: 8,
      quietHours: { enabled: false, start: 22, end: 7 },
      events: {
        tradeExecuted: true,
      },
    }
    mockApi({
      'GET /api/notifications/config': baseConfig,
      'GET /api/notifications/stats': {
        sent: 0,
        errors: 0,
        queueDepth: 0,
        isRunning: true,
        lastSentAt: null,
      },
      'PUT /api/notifications/config': async (req) => {
        const body = await req.json()
        putBodies.push(body)
        return jsonReply({
          success: true,
          config: { ...baseConfig, ...body, telegram: { ...baseConfig.telegram, ...body.telegram } },
        })
      },
    })

    const { container } = renderWithToasts(<NotificationsConfig />)
    const clearBtn = await screen.findByRole('button', { name: 'Clear token' })
    fireEvent.click(clearBtn)
    fireEvent.change(screen.getByLabelText(/Bot Token/i), { target: { value: ' ' } })

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))
    const diffTray = container.querySelector('[data-save-bar-diff]')
    expect(diffTray).toBeTruthy()
    expect(diffTray.textContent).toContain('Connection · Bot Token')
    expect(diffTray.textContent).toContain('Configured → Cleared')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    expect(putBodies).toHaveLength(1)
    expect(putBodies[0].telegram).toEqual({ chatId: '10001', botToken: '' })
  })

  it('shows amber border, Modified badge, and SaveBar diff in BackupRestore', async () => {
    mockApi({
      'GET /api/backups': {
        backups: [],
        fundStateBackups: [],
        config: {
          enabled: true,
          intervalMs: 86400000,
          maxBackups: 7,
          includePriceCache: false,
          fundStateIntervalMs: 3600000,
          fundStateMaxBackups: 24,
        },
      },
    })

    const { container } = renderWithToasts(<BackupRestore />)
    const settingsTab = await screen.findByRole('tab', { name: 'Settings' })
    fireEvent.click(settingsTab)

    const maxBackupsInput = await screen.findByLabelText(/Max Backups/i)
    fireEvent.change(maxBackupsInput, { target: { value: '14' } })

    expect(screen.getByText('Modified')).toBeTruthy()
    expect(container.querySelector('.border-amber-500\\/60')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))
    const diffTray = container.querySelector('[data-save-bar-diff]')
    expect(diffTray).toBeTruthy()
    expect(diffTray.textContent).toContain('Backup Settings · Max Backups')
    expect(diffTray.textContent).toContain('7 → 14')
  })

  it('shows amber border, Modified badge, and canonical SaveBar diff (including persisted-unapplied retries) in ConfigEditor', async () => {
    mockApi({
      'GET /api/coinbase/config?pair=BTC-USDC': {
        pair: 'BTC-USDC',
        aggressiveness: 'moderate',
        baseOrderSize: 100,
        dryRun: true,
        gridWidth: 0.05,
        kFactor: 1.0,
      },
      'GET /api/presets/aggressiveness': {
        presets: {
          conservative: { kFactor: 0.8 },
          moderate: { kFactor: 1.0 },
          aggressive: { kFactor: 1.2 },
          maximum: { kFactor: 1.4 },
        },
      },
      'PUT /api/coinbase/config?pair=BTC-USDC': () => jsonReply(
        { persisted: true, applied: false, error: 'engine starting' },
        503,
      ),
    })

    const { container } = renderWithToasts(
      <BrowserRouter>
        <ConfigEditor exchange="coinbase" pair="BTC-USDC" />
      </BrowserRouter>,
    )

    const kFactorInput = await screen.findByLabelText(/k Factor/i)
    fireEvent.change(kFactorInput, { target: { value: '1.25' } })

    expect(screen.getByText('Modified')).toBeTruthy()
    expect(container.querySelector('.border-amber-500\\/60')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'View diff' }))
    const diffTray = container.querySelector('[data-save-bar-diff]')
    expect(diffTray).toBeTruthy()
    expect(diffTray.textContent).toContain('Core Strategy · k Factor')
    expect(diffTray.textContent).toContain('0.65 → 1.25')

    // Persisted-unapplied save retains the canonical saveSummary diff preview even
    // when the field is edited back to baseline.
    fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }))
    await screen.findByText(/Save again to retry/)

    fireEvent.change(kFactorInput, { target: { value: '0.65' } })
    expect(screen.getByText('Modified')).toBeTruthy()
    expect(container.querySelector('.border-amber-500\\/60')).toBeTruthy()
    const retryDiffTray = container.querySelector('[data-save-bar-diff]')
    expect(retryDiffTray).toBeTruthy()
    expect(retryDiffTray.textContent).toContain('Core Strategy · k Factor')
    expect(retryDiffTray.textContent).toContain('0.65 → 0.65')
  })
})
