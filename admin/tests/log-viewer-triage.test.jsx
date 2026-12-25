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

  it('formats log entries with timestamps for export and reuses precomputed formattedTime', () => {
    const exported = formatLogEntriesForExport([
      SAMPLE_LOGS[0],
      { ...SAMPLE_LOGS[1], formattedTime: '12:34:56.789' },
    ])
    const lines = exported.split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \[INFO\] WebSocket heartbeat acknowledged$/)
    expect(lines[1]).toBe('12:34:56.789 [ERROR] Coinbase REST request timeout after 5000ms')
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
    stream.errorCount = undefined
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

  it('virtualizes 2,000 buffered rows into a bounded DOM window while Copy and Download export all matching lines', async () => {
    const twoThousandLogs = Array.from({ length: 2000 }, (_, i) => ({
      id: i + 1,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: i % 10 === 0 ? 'stderr' : 'stdout',
      line: `Entry ${i + 1} ${i % 10 === 0 ? 'ERROR' : 'INFO'} payload`,
      lineLower: `entry ${i + 1} ${i % 10 === 0 ? 'error' : 'info'} payload`,
    }))
    stream.logs = twoThousandLogs
    stream.errorCount = 200

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    let downloadedBlob = null
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      downloadedBlob = blob
      return 'blob:virtualized-export'
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    renderViewer()

    expect(screen.getByText('2000 lines')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Errors only (200)' })).toBeTruthy()

    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    const renderedRows = region.querySelectorAll('[data-log-row]')
    expect(renderedRows.length).toBeGreaterThan(0)
    expect(renderedRows.length).toBeLessThan(100)
    // Auto-scrolled to bottom, so the newest line is mounted in the DOM window
    expect(screen.getByText('Entry 2000 INFO payload')).toBeTruthy()

    // Copy exports all 2,000 matching lines, not just the visible window
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const copiedLines = writeText.mock.calls[0][0].split('\n')
    expect(copiedLines).toHaveLength(2000)
    expect(copiedLines[0]).toBe('19:00:01.104 Entry 1 ERROR payload')
    expect(copiedLines[1999]).toBe('19:00:01.104 Entry 2000 INFO payload')

    // Download also exports all 2,000 matching lines
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(downloadedBlob).not.toBeNull()
    const downloadedText = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(reader.error)
      reader.readAsText(downloadedBlob)
    })
    const downloadedLines = String(downloadedText).split('\n')
    expect(downloadedLines).toHaveLength(2000)
    expect(downloadedLines[0]).toBe('19:00:01.104 Entry 1 ERROR payload')
    expect(downloadedLines[1999]).toBe('19:00:01.104 Entry 2000 INFO payload')
  })

  it('preserves scrollTop and keeps mounted rows in view when toggling Fullscreen on and off while scroll-paused', () => {
    const twoThousandLogs = Array.from({ length: 2000 }, (_, i) => ({
      id: i + 1,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: i % 10 === 0 ? 'stderr' : 'stdout',
      line: `Entry ${i + 1} payload`,
      lineLower: `entry ${i + 1} payload`,
    }))
    stream.logs = twoThousandLogs
    stream.errorCount = 200

    renderViewer()

    const getOffsetY = (region) => {
      const firstRow = region.querySelector('[data-log-row]')
      expect(firstRow).toBeTruthy()
      const wrapper = firstRow.parentElement
      expect(wrapper.style.gap).toBe('2px')
      expect(firstRow.style.height).toBe('24px')
      const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(wrapper.style.transform)
      expect(match).not.toBeNull()
      return Number(match[1])
    }

    const inlineRegion = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    Object.defineProperty(inlineRegion, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(inlineRegion, 'clientHeight', { value: 512, configurable: true })
    inlineRegion.scrollTop = 25000
    fireEvent.scroll(inlineRegion)

    expect(screen.getByRole('button', { name: /Paused · Jump to latest/ })).toBeTruthy()
    const inlineRows = inlineRegion.querySelectorAll('[data-log-row]')
    const inlineOffsetY = getOffsetY(inlineRegion)
    expect(inlineOffsetY).toBeLessThanOrEqual(25000)
    expect(inlineOffsetY + inlineRows.length * 26).toBeGreaterThan(25000)
    expect(within(inlineRegion).getByText('Entry 962 payload')).toBeTruthy()

    // Toggle Fullscreen ON: container remounts inside ModalDialog
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    const dialog = screen.getByRole('dialog', { name: 'Coinbase Exchange Engine Logs' })
    const fullscreenRegion = within(dialog).getByRole('region', { name: 'Coinbase exchange engine log output' })
    expect(fullscreenRegion).not.toBe(inlineRegion)
    expect(fullscreenRegion.scrollTop).toBe(25000)
    expect(within(dialog).getByRole('button', { name: /Paused · Jump to latest/ })).toBeTruthy()

    const fullscreenRows = fullscreenRegion.querySelectorAll('[data-log-row]')
    const fullscreenOffsetY = getOffsetY(fullscreenRegion)
    expect(fullscreenOffsetY).toBeLessThanOrEqual(fullscreenRegion.scrollTop)
    expect(fullscreenOffsetY + fullscreenRows.length * 26).toBeGreaterThan(fullscreenRegion.scrollTop)
    expect(within(fullscreenRegion).getByText('Entry 962 payload')).toBeTruthy()

    // Toggle Fullscreen OFF: container remounts inline
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    const restoredInlineRegion = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    expect(restoredInlineRegion).not.toBe(fullscreenRegion)
    expect(restoredInlineRegion.scrollTop).toBe(25000)
    expect(screen.getByRole('button', { name: /Paused · Jump to latest/ })).toBeTruthy()

    const restoredRows = restoredInlineRegion.querySelectorAll('[data-log-row]')
    const restoredOffsetY = getOffsetY(restoredInlineRegion)
    expect(restoredOffsetY).toBeLessThanOrEqual(restoredInlineRegion.scrollTop)
    expect(restoredOffsetY + restoredRows.length * 26).toBeGreaterThan(restoredInlineRegion.scrollTop)
    expect(within(restoredInlineRegion).getByText('Entry 962 payload')).toBeTruthy()
  })
})
