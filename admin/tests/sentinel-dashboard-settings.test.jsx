import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'


const initialConfig = {
  enabled: true,
  feeds: [],
  pollIntervalMs: 300_000,
  maxAlerts: 200,
  aiClassification: { enabled: true, maxPerHour: 10 },
  keywords: { critical: ['rate hike', 'emergency'], warning: ['inflation'], info: ['GDP'] },
}

let config
let write
let readbackFails
let aiStatus
const reply = (body, status = 200) => jsonReply(body, status)

beforeEach(() => {
  config = structuredClone(initialConfig)
  readbackFails = false
  aiStatus = {}
  write = vi.fn(async updates => {
    config = {
      ...config,
      ...updates,
      aiClassification: { ...config.aiClassification, ...updates.aiClassification },
      keywords: { ...config.keywords, ...updates.keywords },
    }
    return reply({ config })
  })
  mockApi([
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/status',
    'POST /api/sentinel/poll',
    'PUT /api/sentinel/config',
  ], async (url, options) => {
    if (url === '/api/sentinel/status') {
      if (readbackFails) return reply({ error: 'Status unavailable' }, 503)
      return reply({ running: true, config, ...aiStatus })
    }
    if (url === '/api/sentinel/config' && options?.method === 'PUT') return write(JSON.parse(options.body))
    return reply({ items: [] })
  })
})


async function openSettings() {
  render(<SentinelDashboard />)
  fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))
  await screen.findByRole('heading', { name: 'Sentinel Settings' })
}

const field = name => screen.getByLabelText(name)
const button = name => screen.getByRole('button', { name })
const change = (name, value) => fireEvent.change(field(name), { target: { value } })
const save = () => fireEvent.click(button('Save Settings'))

describe('Sentinel dashboard settings', () => {
  it('shows the last AI classification error beside the AI toggle', async () => {
    aiStatus = { aiLastError: 'provider returned HTTP 401', aiLastErrorAt: '2026-12-13T12:00:00.000Z', aiLastSuccessAt: null }
    await openSettings()

    expect(await screen.findByText(/Last AI classification failed \(provider returned HTTP 401\)/)).toBeTruthy()
    expect(screen.queryByText(/Last AI classification succeeded/)).toBeNull()
  })

  it('hides the AI classification notice once AI Classification is saved as off', async () => {
    aiStatus = { aiLastError: 'provider returned HTTP 401', aiLastErrorAt: '2026-12-13T12:00:00.000Z' }
    await openSettings()
    const notice = /Last AI classification failed/
    expect(await screen.findByText(notice)).toBeTruthy()

    // The saved setting decides, not the unsaved draft.
    fireEvent.click(field('AI Classification'))
    expect(screen.getByText(notice)).toBeTruthy()

    save()
    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    expect(screen.queryByText(notice)).toBeNull()
  })

  it('loads persisted values and sends the edited settings once on explicit save', async () => {
    await openSettings()

    expect(field('Poll Interval').value).toBe('5')
    expect(field('Poll Interval unit').value).toBe('min')
    expect(field('Max Alerts Retained').value).toBe('200')
    expect(field('AI Classification').getAttribute('role')).toBe('switch')
    expect(field('AI Classification').getAttribute('aria-checked')).toBe('true')
    expect(field('Max AI Classifications / Hour').value).toBe('10')
    expect(field('Critical').value).toBe('rate hike\nemergency')
    expect(field('Critical').getAttribute('rows')).toBe('4')
    expect(field('Warning').value).toBe('inflation')
    expect(field('Info').value).toBe('GDP')
    expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()

    change('Poll Interval', '30')
    change('Max Alerts Retained', '5000')
    change('Max AI Classifications / Hour', '25')
    change('Critical', ' court ruling, ,bank closure\n emergency ')
    change('Warning', ' ')
    change('Info', 'Treasury, CPI')
    expect(write).not.toHaveBeenCalled()
    save()

    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
    expect(write).toHaveBeenCalledExactlyOnceWith({
      pollIntervalMs: 1_800_000,
      maxAlerts: 5000,
      aiClassification: { maxPerHour: 25 },
      keywords: { critical: ['court ruling', 'bank closure', 'emergency'], warning: [], info: ['Treasury', 'CPI'] },
    })
    expect(field('Critical').value).toBe('court ruling\nbank closure\nemergency')
  })

  it('hides Max AI Classifications / Hour when AI Classification is unchecked and preserves its draft value on toggle', async () => {
    await openSettings()
    expect(field('AI Classification').getAttribute('aria-checked')).toBe('true')
    expect(field('Max AI Classifications / Hour').value).toBe('10')

    change('Max AI Classifications / Hour', '25')
    fireEvent.click(field('AI Classification'))
    expect(field('AI Classification').getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByLabelText('Max AI Classifications / Hour')).toBeNull()

    // Re-checking reveals the input with the unsaved draft value intact.
    fireEvent.click(field('AI Classification'))
    expect(field('AI Classification').getAttribute('aria-checked')).toBe('true')
    expect(field('Max AI Classifications / Hour').value).toBe('25')

    // Saving with AI Classification unchecked sends enabled: false without overwriting maxPerHour.
    fireEvent.click(field('AI Classification'))
    save()
    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    expect(write).toHaveBeenCalledExactlyOnceWith({
      aiClassification: { enabled: false },
    })
  })

  it('retains unsaved settings draft and shows Modified badge when switching between Alerts and Feeds & Settings', async () => {
    await openSettings()
    const settingsTab = screen.getByRole('tab', { name: /Feeds & Settings/ })
    expect(settingsTab.textContent).not.toContain('Modified')

    change('Max Alerts Retained', '350')
    expect(settingsTab.textContent).toContain('Modified')

    fireEvent.click(screen.getByRole('tab', { name: /Alerts/ }))
    expect(screen.queryByLabelText('Max Alerts Retained')).toBeNull()
    expect(screen.getByRole('tab', { name: /Feeds & Settings/ }).textContent).toContain('Modified')

    fireEvent.click(screen.getByRole('tab', { name: /Feeds & Settings/ }))
    expect(field('Max Alerts Retained').value).toBe('350')
    expect(button('Save Settings').disabled).toBe(false)

    fireEvent.click(button('Discard'))
    expect(screen.getByRole('tab', { name: /Feeds & Settings/ }).textContent).not.toContain('Modified')
  })

  it('validates bounds, keeps edits on server rejection, and resets to saved values', async () => {
    await openSettings()
    change('Poll Interval', '0.5')
    save()
    expect(screen.getByRole('alert').textContent).toContain('between 1 minute and 24 hours')
    expect(write).not.toHaveBeenCalled()
    change('Poll Interval', '5')
    change('Max Alerts Retained', '0')
    expect(field('Max Alerts Retained').validity.rangeUnderflow).toBe(true)
    save()
    expect(write).not.toHaveBeenCalled()

    change('Max Alerts Retained', '300')
    write.mockResolvedValueOnce(reply({ errors: ['Retention setting rejected'] }, 400))
    save()
    expect((await screen.findByRole('alert')).textContent).toContain('Retention setting rejected')
    expect(field('Max Alerts Retained').value).toBe('300')
    expect(write).toHaveBeenCalledExactlyOnceWith({ maxAlerts: 300 })

    fireEvent.click(button('Discard'))
    expect(field('Max Alerts Retained').value).toBe('200')
    expect(screen.queryByRole('button', { name: 'Save Settings' })).toBeNull()
    expect(screen.queryByText(/Poll Interval must be/)).toBeNull()
  })

  it('keeps draft edits through status refresh and does not write unrelated settings', async () => {
    await openSettings()
    config = { ...config, maxAlerts: 250 }
    fireEvent.click(button('Force Poll'))
    await waitFor(() => expect(field('Max Alerts Retained').value).toBe('250'))

    change('Info', 'Fed meeting')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    config = { ...config, maxAlerts: 275 }
    fireEvent.click(button('Force Poll'))
    await waitFor(() => expect(button('Force Poll').disabled).toBe(false))
    expect(field('Info').value).toBe('Fed meeting')

    save()
    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    expect(write).toHaveBeenCalledExactlyOnceWith({ keywords: { info: ['Fed meeting'] } })
    expect(field('Max Alerts Retained').value).toBe('275')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })

  it('blocks settings during another config write and an uncertain outcome until readback succeeds', async () => {
    await openSettings()
    change('Info', 'New keyword')
    let finishWrite
    write.mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers()
      finishWrite = resolve
      return promise
    })
    fireEvent.click(button('Disable service'))

    for (const name of ['Poll Interval', 'Poll Interval unit', 'Max Alerts Retained', 'AI Classification', 'Max AI Classifications / Hour', 'Critical', 'Warning', 'Info']) {
      expect(field(name).matches(':disabled')).toBe(true)
    }
    expect(button('Discard').disabled).toBe(true)
    save()
    expect(write).toHaveBeenCalledTimes(1)

    readbackFails = true
    await act(async () => finishWrite(reply({ error: 'Save outcome unknown' }, 503)))
    expect(screen.getByText(/Configuration save outcome is unknown/)).toBeTruthy()
    expect(button('Save Settings').disabled).toBe(true)
    readbackFails = false
    fireEvent.click(button('Retry'))
    await waitFor(() => expect(button('Save Settings').disabled).toBe(false))
    expect(field('Info').value).toBe('New keyword')
    save()
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2))
    expect(write).toHaveBeenLastCalledWith({ keywords: { info: ['New keyword'] } })
  })

  it('displays active provider and default model when AI Classification is enabled and ready', async () => {
    aiStatus = {
      aiReadiness: { ready: true, providerName: 'OpenAI', defaultModel: 'gpt-4o-mini', reason: null },
    }
    render(<BrowserRouter><SentinelDashboard /></BrowserRouter>)
    fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))
    await screen.findByRole('heading', { name: 'Sentinel Settings' })

    const readyRow = screen.getByText(/AI provider ready:/).closest('[role="status"]')
    expect(readyRow.textContent).toContain('OpenAI')
    expect(readyRow.textContent).toContain('gpt-4o-mini')
    expect(screen.queryByRole('link', { name: /Configure AI Providers/ })).toBeNull()
  })

  it('immediately shows a readiness warning linking to /ai when enabling AI Classification without a ready provider', async () => {
    config = { ...config, aiClassification: { enabled: false, maxPerHour: 10 } }
    aiStatus = {
      aiReadiness: {
        ready: false,
        providerName: null,
        defaultModel: null,
        reason: 'No enabled API provider is configured',
      },
    }
    render(<BrowserRouter><SentinelDashboard /></BrowserRouter>)
    fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))
    await screen.findByRole('heading', { name: 'Sentinel Settings' })

    expect(screen.queryByRole('link', { name: /Configure AI Providers/ })).toBeNull()

    fireEvent.click(field('AI Classification'))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('No enabled API provider is configured')
    const link = screen.getByRole('link', { name: /Configure AI Providers/ })
    expect(link.getAttribute('href')).toBe('/ai')
  })
})
