import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import LogViewer from '../src/components/LogViewer'
import { ToastProvider } from '../src/components/ui/Toast'
import { flushResultToast } from '../src/utils/flushResult.mjs'
import {
  buildLogDownloadFilename,
  formatLogEntriesForExport,
  formatLogServiceLabel,
  formatLogServiceSlug,
} from '../src/utils/logService.mjs'

const { stream } = vi.hoisted(() => ({
  stream: {
    logs: [],
    subscribed: true,
    connected: true,
    error: null,
    clear: vi.fn(),
    flush: vi.fn(),
    flushing: false,
    flushResult: null,
    terminal: null,
    retry: vi.fn(),
    lastLines: null,
  },
}))

vi.mock('../src/hooks/useLogStream', () => ({
  useLogStream: (_processName, opts) => {
    stream.lastLines = opts?.lines
    return stream
  },
}))

const SAMPLE_LOGS = [
  { id: 1, timestamp: '2026-12-24T19:00:01.104Z', type: 'stdout', line: '[INFO] WebSocket heartbeat acknowledged' },
  { id: 2, timestamp: '2026-12-24T19:00:02.250Z', type: 'stderr', line: '[ERROR] Coinbase REST request timeout after 5000ms' },
  { id: 3, timestamp: '2026-12-24T19:00:03.500Z', type: 'stdout', line: '[WARN] Reconnecting private feed' },
  { id: 4, timestamp: '2026-12-24T19:00:04.819Z', type: 'stderr', line: '[ERROR] Order sync aborted: upstream gateway timeout' },
]

const renderViewer = (props = {}) => render(
  <ToastProvider>
    <LogViewer processName="critical-mass-coinbase" exchange="coinbase" {...props} />
  </ToastProvider>,
)

describe('logService and flushResult helpers', () => {
  it('formats plain service labels and slugs without raw process names', () => {
    expect(formatLogServiceLabel('critical-mass')).toBe('Gateway')
    expect(formatLogServiceLabel('critical-mass-coinbase', 'coinbase')).toBe('Coinbase exchange engine')
    expect(formatLogServiceLabel('critical-mass-gemini')).toBe('Gemini exchange engine')
    expect(formatLogServiceLabel('critical-mass-cryptocom', 'cryptocom')).toBe('Crypto.com exchange engine')

    expect(formatLogServiceSlug('critical-mass')).toBe('gateway')
    expect(formatLogServiceSlug('critical-mass-coinbase', 'coinbase')).toBe('coinbase-engine')
  })

  it('builds .log download filenames with service slug and timestamp', () => {
    const fixedDate = new Date(2026, 11, 24, 9, 5, 3)
    expect(buildLogDownloadFilename('critical-mass', undefined, fixedDate)).toBe('gateway-2026-12-24-090503.log')
    expect(buildLogDownloadFilename('critical-mass-coinbase', 'coinbase', fixedDate)).toBe('coinbase-engine-2026-12-24-090503.log')
  })

  it('formats log entries with timestamps for export', () => {
    const exported = formatLogEntriesForExport([SAMPLE_LOGS[0], SAMPLE_LOGS[1]])
    const lines = exported.split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \[INFO\] WebSocket heartbeat acknowledged$/)
    expect(lines[1]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \[ERROR\] Coinbase REST request timeout after 5000ms$/)
  })

  it('uses plain service names and saved service logs copy in flushResultToast', () => {
    const success = flushResultToast({ success: true }, 'critical-mass-coinbase', 'coinbase')
    expect(success).toEqual({
      type: 'success',
      title: 'Logs Flushed',
      message: 'Flushed saved service logs for Coinbase exchange engine',
    })
    expect(success.message).not.toMatch(/critical-mass|PM2/i)

    const failure = flushResultToast({ success: false, reason: 'disk busy' }, 'critical-mass')
    expect(failure).toEqual({
      type: 'error',
      title: 'Flush Failed',
      message: 'Failed to flush saved service logs for Gateway: disk busy',
    })
    expect(failure.message).not.toMatch(/critical-mass|PM2/i)
  })
})

describe('LogViewer triage toolbar, export, scroll-pause pill, and plain labels', () => {
  beforeEach(() => {
    stream.logs = SAMPLE_LOGS
    stream.subscribed = true
    stream.connected = true
    stream.error = null
    stream.flushing = false
    stream.flushResult = null
    stream.terminal = null
    stream.clear.mockReset()
    stream.flush.mockReset()
    stream.retry.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders FormSelect for Tail and updates the requested tail line count', () => {
    renderViewer()
    const tailSelect = screen.getByLabelText('Tail:')
    expect(tailSelect.tagName).toBe('SELECT')
    expect(tailSelect.value).toBe('500')

    fireEvent.change(tailSelect, { target: { value: '1000' } })
    expect(tailSelect.value).toBe('1000')
    expect(stream.lastLines).toBe(1000)
  })

  it('filters buffered lines by case-insensitive search and Errors only toggle, updating the counter', () => {
    renderViewer()
    expect(screen.getByText('4 lines')).toBeTruthy()
    const errorsToggle = screen.getByRole('button', { name: 'Errors only (2)' })
    expect(errorsToggle.getAttribute('aria-pressed')).toBe('false')

    // Toggle Errors only
    fireEvent.click(errorsToggle)
    expect(errorsToggle.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('2 of 4 lines')).toBeTruthy()
    expect(screen.queryByText(/WebSocket heartbeat/)).toBeNull()
    expect(screen.getByText(/Coinbase REST request timeout/)).toBeTruthy()
    expect(screen.getByText(/Order sync aborted/)).toBeTruthy()

    // Combine with case-insensitive search
    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    fireEvent.change(searchInput, { target: { value: 'ABORTED' } })
    expect(screen.getByText('1 of 4 lines')).toBeTruthy()
    expect(screen.queryByText(/Coinbase REST request timeout/)).toBeNull()
    expect(screen.getByText(/Order sync aborted/)).toBeTruthy()

    // Clear search with one-click clear button
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(searchInput.value).toBe('')
    expect(screen.getByText('2 of 4 lines')).toBeTruthy()
  })

  it('shows an empty-filter state with Reset filters when no lines match', () => {
    renderViewer()
    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    fireEvent.change(searchInput, { target: { value: 'nonexistent-needle' } })

    expect(screen.getByText('0 of 4 lines')).toBeTruthy()
    expect(screen.getByText('No log lines match the current filters.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy' }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Download' }).disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    expect(searchInput.value).toBe('')
    expect(screen.getByText('4 lines')).toBeTruthy()
    expect(screen.getByText(/WebSocket heartbeat/)).toBeTruthy()
  })

  it('copies currently visible filtered lines to clipboard and shows a confirmation toast', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    renderViewer()
    fireEvent.click(screen.getByRole('button', { name: 'Errors only (2)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const copiedText = writeText.mock.calls[0][0]
    expect(copiedText.split('\n')).toHaveLength(2)
    expect(copiedText).toContain('Coinbase REST request timeout')
    expect(copiedText).toContain('Order sync aborted')
    expect(copiedText).not.toContain('WebSocket heartbeat')

    expect(await screen.findByText('Logs Copied')).toBeTruthy()
    expect(screen.getByText('Copied 2 lines from Coinbase exchange engine')).toBeTruthy()
  })

  it('downloads visible lines as a .log file named with service slug and timestamp and defers object URL revocation', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:log-export')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    let createdLink = null
    const originalCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName, options) => {
      const el = originalCreateElement(tagName, options)
      if (tagName === 'a') createdLink = el
      return el
    })

    renderViewer()
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))

    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    expect(createdLink).not.toBeNull()
    expect(createdLink.download).toMatch(/^coinbase-engine-\d{4}-\d{2}-\d{2}-\d{6}\.log$/)

    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:log-export'))
  })

  it('shows Paused · Jump to latest pill when scrolled >50px above bottom and resumes on click', () => {
    renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })

    Object.defineProperty(region, 'scrollHeight', { value: 1000, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 300, configurable: true })
    region.scrollTop = 500 // 200px above bottom (> 50px)

    expect(screen.queryByRole('button', { name: /Paused · Jump to latest/ })).toBeNull()

    fireEvent.scroll(region)
    const pill = screen.getByRole('button', { name: /Paused · Jump to latest/ })
    expect(pill).toBeTruthy()

    fireEvent.click(pill)
    expect(region.scrollTop).toBe(1000)
    expect(screen.queryByRole('button', { name: /Paused · Jump to latest/ })).toBeNull()
  })

  it('unsets Paused · Jump to latest and resumes auto-scroll when filtering shrinks the list below the viewport', () => {
    renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })

    let scrollHeight = 1000
    Object.defineProperty(region, 'scrollHeight', { get: () => scrollHeight, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 300, configurable: true })
    region.scrollTop = 500 // 200px above bottom (> 50px)

    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: /Paused · Jump to latest/ })).toBeTruthy()

    // Filtering shrinks content below viewport height (non-scrollable)
    scrollHeight = 120
    region.scrollTop = 0
    fireEvent.click(screen.getByRole('button', { name: 'Errors only (2)' }))

    expect(screen.queryByRole('button', { name: /Paused · Jump to latest/ })).toBeNull()

    // Clearing the filter restores a tall list and auto-scrolls to the bottom because auto-scroll resumed
    scrollHeight = 1000
    fireEvent.click(screen.getByRole('button', { name: 'Errors only (2)' }))
    expect(region.scrollTop).toBe(1000)
  })

  it('uses plain service labels with no raw process names or PM2 jargon in tooltip and ConfirmDialog', () => {
    renderViewer({ processName: 'critical-mass-coinbase', exchange: 'coinbase' })

    const flushButton = screen.getByRole('button', { name: 'Flush' })
    expect(flushButton.getAttribute('title')).toBe('Permanently truncate saved service logs for Coinbase exchange engine')
    expect(flushButton.getAttribute('title')).not.toMatch(/critical-mass|PM2/i)

    fireEvent.click(flushButton)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Flush logs for Coinbase exchange engine?')).toBeTruthy()
    expect(dialog.textContent).toContain('saved service logs for Coinbase exchange engine')
    expect(dialog.textContent).not.toMatch(/critical-mass|PM2/i)
  })
})
