import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import LogViewer from '../src/components/LogViewer'
import { ToastProvider } from '../src/components/ui/Toast'
import { flushResultToast } from '../src/utils/flushResult.mjs'
import {
  buildLogDownloadFilename,
  buildPairLogMatcher,
  formatLogEntriesForExport,
  formatLogServiceLabel,
  formatLogServiceSlug,
  matchesPairLogLine,
} from '../src/utils/logService.mjs'

const { stream } = vi.hoisted(() => ({
  stream: {
    logs: [],
    evictedCount: 0,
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

  it('uses plain service names and Delete saved logs copy in flushResultToast', () => {
    const success = flushResultToast({ success: true }, 'critical-mass-coinbase', 'coinbase')
    expect(success).toEqual({
      type: 'success',
      title: 'Saved Logs Deleted',
      message: 'Deleted saved logs for Coinbase exchange engine',
    })
    expect(success.message).not.toMatch(/critical-mass|PM2|\.gz|logs folder|clear/i)

    const failure = flushResultToast({ success: false, reason: 'disk busy' }, 'critical-mass')
    expect(failure).toEqual({
      type: 'error',
      title: 'Delete Failed',
      message: 'Failed to delete saved logs for Gateway: disk busy',
    })
    expect(failure.message).not.toMatch(/critical-mass|PM2|\.gz|logs folder|clear/i)
  })
})

describe('LogViewer triage toolbar, export, scroll-pause pill, and plain labels', () => {
  beforeEach(() => {
    stream.logs = SAMPLE_LOGS
    stream.errorCount = undefined
    stream.evictedCount = 0
    stream.maxLineChars = undefined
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

  it('renders FormSelect for Lines and updates the requested tail line count', () => {
    renderViewer()
    const linesSelect = screen.getByLabelText('Lines:')
    expect(linesSelect.tagName).toBe('SELECT')
    expect(linesSelect.value).toBe('500')

    fireEvent.change(linesSelect, { target: { value: '1000' } })
    expect(linesSelect.value).toBe('1000')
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
    // 40 lines -> totalScrollHeight = 40 * 26 - 2 + 24 = 1062px (> 512px default viewport)
    // 2 stderr lines -> totalScrollHeight = 2 * 26 - 2 + 24 = 74px (< 512px viewport)
    stream.logs = Array.from({ length: 40 }, (_, i) => ({
      id: i + 1,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: i === 1 || i === 3 ? 'stderr' : 'stdout',
      line: i === 1 || i === 3 ? `[ERROR] Failure #${i + 1}` : `[INFO] Heartbeat #${i + 1}`,
      lineLower: i === 1 || i === 3 ? `[error] failure #${i + 1}` : `[info] heartbeat #${i + 1}`,
    }))
    renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })

    Object.defineProperty(region, 'scrollHeight', { value: 1062, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })
    region.scrollTop = 200 // 350px above bottom (> 50px)

    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: /Paused · Jump to latest/ })).toBeTruthy()

    // Filtering shrinks content below viewport height (non-scrollable)
    fireEvent.click(screen.getByRole('button', { name: 'Errors only (2)' }))

    expect(screen.queryByRole('button', { name: /Paused · Jump to latest/ })).toBeNull()

    // Clearing the filter restores the tall list and auto-scrolls to totalScrollHeight because auto-scroll resumed
    fireEvent.click(screen.getByRole('button', { name: 'Errors only (2)' }))
    expect(region.scrollTop).toBe(1062)
  })

  it('uses Clear view with explanatory tooltip, moves Delete saved logs into More overflow menu, and uses plain language in ConfirmDialog', () => {
    renderViewer({ processName: 'critical-mass-coinbase', exchange: 'coinbase' })

    const clearViewButton = screen.getByRole('button', { name: 'Clear view' })
    expect(clearViewButton.getAttribute('title')).toMatch(/this browser tab/i)
    expect(screen.queryByRole('button', { name: 'Flush' })).toBeNull()

    const moreButton = screen.getByRole('button', { name: 'More' })
    expect(moreButton.getAttribute('aria-haspopup')).toBe('menu')
    expect(moreButton.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(moreButton)
    expect(moreButton.getAttribute('aria-expanded')).toBe('true')
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('separator')).toBeTruthy()
    const deleteItem = within(menu).getByRole('menuitem', { name: /Delete saved logs/ })
    expect(deleteItem.getAttribute('title')).toBe('Delete saved logs for Coinbase exchange engine')
    expect(deleteItem.getAttribute('title')).not.toMatch(/critical-mass|PM2/i)
    expect(deleteItem.textContent).toContain('Permanently empties the active server log file')

    fireEvent.click(deleteItem)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Delete saved logs for Coinbase exchange engine?')).toBeTruthy()
    expect(dialog.textContent).toMatch(/permanently removes active server log lines for Coinbase exchange engine/i)
    expect(dialog.textContent).toMatch(/archived backups stay intact/i)
    expect(dialog.textContent).not.toMatch(/\.gz|logs folder|\bclear/i)
    expect(dialog.textContent).not.toMatch(/critical-mass|PM2/i)
    expect(within(dialog).getByRole('button', { name: 'Delete saved logs' })).toBeTruthy()
  })

  it('supports keyboard navigation, Escape dismissal, and outside-click dismissal on the More overflow menu (including inside fullscreen)', () => {
    renderViewer({ processName: 'critical-mass', exchange: undefined })

    const moreButton = screen.getByRole('button', { name: 'More' })
    moreButton.focus()

    // ArrowDown opens the menu and focuses the Delete saved logs menuitem
    fireEvent.keyDown(moreButton, { key: 'ArrowDown' })
    const menu = screen.getByRole('menu')
    const deleteItem = within(menu).getByRole('menuitem', { name: /Delete saved logs/ })
    expect(document.activeElement).toBe(deleteItem)

    // ArrowDown / ArrowUp / Home / End keep focus on menu items
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(deleteItem)
    fireEvent.keyDown(menu, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(deleteItem)
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(document.activeElement).toBe(deleteItem)
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(deleteItem)

    // Escape closes the menu and restores focus to the More button
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(moreButton)

    // Clicking outside closes the menu
    fireEvent.click(moreButton)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()

    // Tab closes the menu
    fireEvent.click(moreButton)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()

    // Inside fullscreen, Escape closes the More menu without closing the fullscreen dialog
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    const dialog = screen.getByRole('dialog', { name: 'Gateway Logs' })
    const fsMoreButton = within(dialog).getByRole('button', { name: 'More' })
    fireEvent.click(fsMoreButton)
    expect(within(dialog).getByRole('menu')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(within(dialog).queryByRole('menu')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Gateway Logs' })).toBeTruthy()
    expect(document.activeElement).toBe(fsMoreButton)
  })

  it('restores focus to the More trigger when keyboard-opened Delete saved logs confirmation is cancelled', () => {
    renderViewer({ processName: 'critical-mass-coinbase', exchange: 'coinbase' })

    const moreButton = screen.getByRole('button', { name: 'More' })
    moreButton.focus()

    // Focus More -> ArrowDown -> focused Delete saved logs menuitem -> confirmation -> Cancel
    fireEvent.keyDown(moreButton, { key: 'ArrowDown' })
    const deleteItem = within(screen.getByRole('menu')).getByRole('menuitem', { name: /Delete saved logs/ })
    expect(document.activeElement).toBe(deleteItem)

    fireEvent.click(deleteItem)
    expect(screen.queryByRole('menu')).toBeNull()
    const confirmDialog = screen.getByRole('dialog', { name: 'Delete saved logs for Coinbase exchange engine?' })
    const cancelButton = within(confirmDialog).getByRole('button', { name: 'Cancel' })
    expect(document.activeElement).toBe(cancelButton)

    fireEvent.click(cancelButton)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(stream.flush).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(moreButton)

    // Repeat and cancel via Escape (native dialog cancel + close)
    fireEvent.keyDown(moreButton, { key: 'ArrowDown' })
    const deleteItemSecond = within(screen.getByRole('menu')).getByRole('menuitem', { name: /Delete saved logs/ })
    expect(document.activeElement).toBe(deleteItemSecond)

    fireEvent.click(deleteItemSecond)
    const confirmDialogSecond = screen.getByRole('dialog', { name: 'Delete saved logs for Coinbase exchange engine?' })
    act(() => {
      confirmDialogSecond.dispatchEvent(new Event('cancel', { cancelable: true }))
      confirmDialogSecond.close()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(stream.flush).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(moreButton)

    // Inside fullscreen, cancelling Delete saved logs restores focus to the fullscreen More trigger
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    const fsDialog = screen.getByRole('dialog', { name: 'Coinbase Exchange Engine Logs' })
    const fsMoreButton = within(fsDialog).getByRole('button', { name: 'More' })
    fsMoreButton.focus()
    fireEvent.keyDown(fsMoreButton, { key: 'ArrowDown' })
    const fsDeleteItem = within(fsDialog).getByRole('menuitem', { name: /Delete saved logs/ })
    expect(document.activeElement).toBe(fsDeleteItem)

    fireEvent.click(fsDeleteItem)
    const fsConfirmDialog = screen.getByRole('dialog', { name: 'Delete saved logs for Coinbase exchange engine?' })
    fireEvent.click(within(fsConfirmDialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'Delete saved logs for Coinbase exchange engine?' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Coinbase Exchange Engine Logs' })).toBe(fsDialog)
    expect(stream.flush).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(fsMoreButton)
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

  it('anchors paused scrollTop to the topmost visible entry across 2000-line eviction bursts', () => {
    const makeEntry = (id) => ({
      id,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${id} payload`,
      lineLower: `entry ${id} payload`,
    })
    stream.logs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 1))
    stream.errorCount = 0
    stream.evictedCount = 0

    const { rerender } = renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })

    // Pause at scrollTop = 2600 (100 rows down; topmost visible row is index 99, Entry 100)
    region.scrollTop = 2600
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: /Paused · Jump to latest/ })).toBeTruthy()
    expect(within(region).getByText('Entry 100 payload')).toBeTruthy()

    // Append a 50-line burst evicting IDs 1..50 -> shift scrollTop upward by 50 * 26 = 1300px
    stream.logs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 51))
    stream.evictedCount = 50
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )

    expect(region.scrollTop).toBe(2600 - 50 * 26)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    expect(within(region).getByText('Entry 100 payload')).toBeTruthy()
  })

  it('compensates paused scrollTop by only evicted rows matching active filters', () => {
    const makeEntry = (id) => {
      const isErr = id % 10 === 0
      return {
        id,
        timestamp: '2026-12-24T19:00:01.104Z',
        formattedTime: '19:00:01.104',
        type: isErr ? 'stderr' : 'stdout',
        line: `Entry ${id} ${isErr ? 'ERROR' : 'INFO'}`,
        lineLower: `entry ${id} ${isErr ? 'error' : 'info'}`,
      }
    }
    // 2000 lines -> 200 stderr lines (IDs 10, 20, ..., 2000)
    stream.logs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 1))
    stream.errorCount = 200
    stream.evictedCount = 0

    const { rerender } = renderViewer()
    fireEvent.click(screen.getByRole('button', { name: 'Errors only (200)' }))

    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    // 200 visible rows -> totalHeight = 200 * 26 - 2 = 5198, + 24px padding = 5222
    Object.defineProperty(region, 'scrollHeight', { value: 5222, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })

    // Pause at scrollTop = 520 (20 filtered rows down; index 19 -> ID 200)
    region.scrollTop = 520
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    expect(within(region).getByText('Entry 200 ERROR')).toBeTruthy()

    // Evict 50 raw lines (IDs 1..50), of which only 5 are stderr (IDs 10, 20, 30, 40, 50).
    // Scroll position should shift by 5 * 26 = 130px, not 50 * 26 = 1300px.
    stream.logs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 51))
    stream.evictedCount = 50
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )

    expect(region.scrollTop).toBe(520 - 5 * 26)
    expect(within(region).getByText('Entry 200 ERROR')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
  })

  it('clamps scrollTop to 0 and updates the paused pill when eviction removes the anchored row', () => {
    const makeEntry = (id) => ({
      id,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${id} payload`,
      lineLower: `entry ${id} payload`,
    })
    stream.logs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 1))
    stream.errorCount = 0
    stream.evictedCount = 0

    const { rerender } = renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })

    // Pause near the top (index 9 -> Entry 10)
    region.scrollTop = 260
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()

    // Evict 50 rows (IDs 1..50), removing Entry 10
    stream.logs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 51))
    stream.evictedCount = 50
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )

    expect(region.scrollTop).toBe(0)
    const evictedPill = screen.getByRole('button', { name: 'Paused · Oldest lines evicted · Jump to latest' })
    expect(evictedPill).toBeTruthy()
    expect(within(region).getByText('Entry 51 payload')).toBeTruthy()

    // Clicking the pill resumes auto-scroll and clears the evicted notice
    fireEvent.click(evictedPill)
    expect(region.scrollTop).toBe(52022)
    expect(screen.queryByRole('button', { name: /Paused/ })).toBeNull()
  })

  it('includes 24px vertical container padding in maxScrollTop so scrolling reaches true bottom', () => {
    stream.logs = Array.from({ length: 2000 }, (_, i) => ({
      id: i + 1,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${i + 1}`,
      lineLower: `entry ${i + 1}`,
    }))
    stream.errorCount = 0

    renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    // totalHeight = 2000 * 26 - 2 = 51998; + 24px (p-3) = 52022; maxScrollTop = 52022 - 512 = 51510
    Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })

    // Scroll to 51490 (within 50px of true bottom 51510, but > old unpadded maxScrollTop 51486)
    region.scrollTop = 51490
    fireEvent.scroll(region)
    expect(screen.queryByRole('button', { name: /Paused/ })).toBeNull()

    // Pause just above the 50px threshold (scrollTop = 51450 -> 60px above 51510)
    region.scrollTop = 51450
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()

    // Toggle fullscreen ON and verify scrollTop restores to 51450 without clamping short
    fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    const dialog = screen.getByRole('dialog', { name: 'Coinbase Exchange Engine Logs' })
    const fullscreenRegion = within(dialog).getByRole('region', { name: 'Coinbase exchange engine log output' })
    expect(fullscreenRegion.scrollTop).toBe(51450)

    // Scroll all the way to true bottom (51510) and verify auto-scroll resumes
    Object.defineProperty(fullscreenRegion, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(fullscreenRegion, 'clientHeight', { value: 512, configurable: true })
    fullscreenRegion.scrollTop = 51510
    fireEvent.scroll(fullscreenRegion)
    expect(within(dialog).queryByRole('button', { name: /Paused/ })).toBeNull()
  })

  it('uses deterministic high-water horizontal minWidth instead of windowed w-max and resets on clear or process change', () => {
    const wideLine = 'W'.repeat(300)
    stream.logs = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: i === 5 ? wideLine : `Short line ${i + 1}`,
      lineLower: i === 5 ? wideLine.toLowerCase() : `short line ${i + 1}`,
    }))
    stream.errorCount = 0

    const { rerender } = renderViewer({ processName: 'critical-mass-coinbase', exchange: 'coinbase' })
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    const spacer = region.querySelector('[data-log-spacer]')
    expect(spacer).toBeTruthy()
    expect(spacer.className).not.toContain('w-max')

    const initialMinWidth = spacer.style.minWidth
    expect(initialMinWidth).toMatch(/^max\(100%, \d+px\)$/)
    const parsedInitialPx = Number(/max\(100%, (\d+)px\)/.exec(initialMinWidth)[1])
    expect(parsedInitialPx).toBeGreaterThan(2000)

    // Scroll vertically far away from the wide line (row 5 is out of overscan window)
    Object.defineProperty(region, 'scrollHeight', { value: 5222, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })
    region.scrollTop = 4000
    fireEvent.scroll(region)
    expect(region.querySelector('[data-log-spacer]').style.minWidth).toBe(initialMinWidth)

    // Even if the wide line is evicted, high-water width does not collapse
    stream.logs = stream.logs.slice(10)
    stream.evictedCount = 10
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )
    expect(region.querySelector('[data-log-spacer]').style.minWidth).toBe(initialMinWidth)

    // Clicking Clear view resets high-water width
    fireEvent.click(screen.getByRole('button', { name: 'Clear view' }))
    expect(stream.clear).toHaveBeenCalledTimes(1)
    stream.logs = [
      { id: 999, timestamp: '2026-12-24T19:00:01.104Z', formattedTime: '19:00:01.104', type: 'stdout', line: 'Short', lineLower: 'short' },
    ]
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )
    const afterClearPx = Number(/max\(100%, (\d+)px\)/.exec(region.querySelector('[data-log-spacer]').style.minWidth)[1])
    expect(afterClearPx).toBeLessThan(300)

    // Switching process also resets high-water width
    stream.logs = [
      { id: 1000, timestamp: '2026-12-24T19:00:01.104Z', formattedTime: '19:00:01.104', type: 'stdout', line: wideLine, lineLower: wideLine.toLowerCase() },
    ]
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
      </ToastProvider>,
    )
    expect(Number(/max\(100%, (\d+)px\)/.exec(region.querySelector('[data-log-spacer]').style.minWidth)[1])).toBeGreaterThan(2000)

    stream.logs = [
      { id: 1, timestamp: '2026-12-24T19:00:01.104Z', formattedTime: '19:00:01.104', type: 'stdout', line: 'Short', lineLower: 'short' },
    ]
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-gemini" exchange="gemini" />
      </ToastProvider>,
    )
    const geminiRegion = screen.getByRole('region', { name: 'Gemini exchange engine log output' })
    const afterSwitchPx = Number(/max\(100%, (\d+)px\)/.exec(geminiRegion.querySelector('[data-log-spacer]').style.minWidth)[1])
    expect(afterSwitchPx).toBeLessThan(300)
  })

  it('shows Copy and Flush feedback via portaled toasts inside fullscreen dialog without an inline top banner', async () => {
    vi.useFakeTimers()
    try {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText },
        configurable: true,
      })

      const { rerender } = renderViewer()
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
      const dialog = screen.getByRole('dialog', { name: 'Coinbase Exchange Engine Logs' })
      const toastStack = within(dialog).getByTestId('toast-stack')

      // Copy success renders in the portaled toast stack inside dialog, with no inline banner
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }))
        await Promise.resolve()
      })
      const copiedToast = within(toastStack).getByRole('alert')
      expect(copiedToast.textContent).toContain('Logs Copied')
      expect(copiedToast.textContent).toContain('Copied 4 lines from Coinbase exchange engine')
      expect(within(dialog).queryByText(/Logs Copied —/)).toBeNull()

      // Auto-dismisses after 5 seconds
      act(() => {
        vi.advanceTimersByTime(4999)
      })
      expect(within(toastStack).getByText('Logs Copied')).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(1)
      })
      expect(within(toastStack).queryByText('Logs Copied')).toBeNull()

      // Copy failure renders a portaled error toast that persists past 5s until dismissed
      writeText.mockRejectedValueOnce(new Error('Clipboard denied'))
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }))
        await Promise.resolve()
      })
      const errorToast = within(toastStack).getByRole('alert')
      expect(errorToast.textContent).toContain('Copy Failed')
      expect(errorToast.textContent).toContain('Clipboard denied')

      act(() => {
        vi.advanceTimersByTime(10000)
      })
      expect(within(toastStack).getByRole('alert')).toBeTruthy()

      fireEvent.click(within(errorToast).getByRole('button', { name: 'Dismiss notification' }))
      expect(within(toastStack).queryByRole('alert')).toBeNull()

      // Delete saved logs error renders a portaled toast inside fullscreen
      stream.flushResult = { success: false, reason: 'disk full' }
      rerender(
        <ToastProvider>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </ToastProvider>,
      )
      const deleteErrorToast = within(toastStack).getByRole('alert')
      expect(deleteErrorToast.textContent).toContain('Delete Failed')
      expect(deleteErrorToast.textContent).toContain('Failed to delete saved logs for Coinbase exchange engine: disk full')
      fireEvent.click(within(deleteErrorToast).getByRole('button', { name: 'Dismiss notification' }))

      // Closing fullscreen returns to inline view without re-firing flushResult
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByText('Delete Failed')).toBeNull()

      // Delete saved logs success in inline (non-fullscreen) mode still uses standard toast
      stream.flushResult = { success: true }
      rerender(
        <ToastProvider>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </ToastProvider>,
      )
      expect(screen.getByText('Saved Logs Deleted')).toBeTruthy()
      expect(screen.getByText('Deleted saved logs for Coinbase exchange engine')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('commits auto-scroll flushes in a single React render with zero forced layout reads', () => {
    const makeEntry = (id) => ({
      id,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${String(id).padStart(4, '0')} payload`,
      lineLower: `entry ${String(id).padStart(4, '0')} payload`,
    })
    stream.logs = Array.from({ length: 100 }, (_, i) => makeEntry(i + 1))
    stream.errorCount = 0
    stream.evictedCount = 0
    stream.maxLineChars = 30

    let renderCount = 0
    const onRender = () => { renderCount += 1 }
    const { rerender } = render(
      <ToastProvider>
        <React.Profiler id="log-viewer-auto" onRender={onRender}>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </React.Profiler>
      </ToastProvider>,
    )

    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    let layoutReads = 0
    Object.defineProperty(region, 'scrollHeight', {
      get: () => { layoutReads += 1; return 52022 },
      configurable: true,
    })
    Object.defineProperty(region, 'clientHeight', {
      get: () => { layoutReads += 1; return 512 },
      configurable: true,
    })

    // Simulate 10 consecutive growing flushes in auto-scroll mode
    renderCount = 0
    layoutReads = 0
    for (let flush = 1; flush <= 10; flush += 1) {
      const count = 100 + flush * 20
      stream.logs = Array.from({ length: count }, (_, i) => makeEntry(i + 1))
      rerender(
        <ToastProvider>
          <React.Profiler id="log-viewer-auto" onRender={onRender}>
            <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
          </React.Profiler>
        </ToastProvider>,
      )
    }

    expect(renderCount).toBe(10)
    expect(layoutReads).toBe(0)
    expect(region.scrollTop).toBe(300 * 26 - 2 + 24)
  })

  it('commits scroll-paused eviction flushes in a single React render with zero forced layout reads and zero wasted DOM row mounts', () => {
    const makeEntry = (id) => ({
      id,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${String(id).padStart(4, '0')} payload`,
      lineLower: `entry ${String(id).padStart(4, '0')} payload`,
    })
    const entries = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 1))
    stream.logs = entries
    stream.errorCount = 0
    stream.evictedCount = 0
    stream.maxLineChars = 30

    let renderCount = 0
    const onRender = () => { renderCount += 1 }
    const { rerender } = render(
      <ToastProvider>
        <React.Profiler id="log-viewer-paused" onRender={onRender}>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </React.Profiler>
      </ToastProvider>,
    )

    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    let layoutReads = 0
    Object.defineProperty(region, 'scrollHeight', {
      get: () => { layoutReads += 1; return 52022 },
      configurable: true,
    })
    Object.defineProperty(region, 'clientHeight', {
      get: () => { layoutReads += 1; return 512 },
      configurable: true,
    })

    // Pause in the middle of the buffer (index 1000 -> Entry 1001)
    region.scrollTop = 26000
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    expect(within(region).getByText('Entry 1000 payload')).toBeTruthy()

    // Observe DOM childList mutations on the row container during eviction flushes
    const rowsContainer = region.querySelector('[data-log-row]').parentElement
    let domRowMutations = 0
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        domRowMutations += rec.addedNodes.length + rec.removedNodes.length
      }
    })
    observer.observe(rowsContainer, { childList: true })

    renderCount = 0
    layoutReads = 0
    let currentLogs = entries
    let nextId = 2001
    for (let flush = 1; flush <= 10; flush += 1) {
      const appended = Array.from({ length: 20 }, () => makeEntry(nextId++))
      currentLogs = currentLogs.slice(20).concat(appended)
      stream.logs = currentLogs
      stream.evictedCount = flush * 20
      rerender(
        <ToastProvider>
          <React.Profiler id="log-viewer-paused" onRender={onRender}>
            <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
          </React.Profiler>
        </ToastProvider>,
      )
    }

    // Flush any queued MutationObserver records
    const pendingRecords = observer.takeRecords()
    for (const rec of pendingRecords) {
      domRowMutations += rec.addedNodes.length + rec.removedNodes.length
    }
    observer.disconnect()

    expect(renderCount).toBe(10)
    expect(layoutReads).toBe(0)
    expect(domRowMutations).toBe(0)
    expect(region.scrollTop).toBe(26000 - 200 * 26)
    expect(within(region).getByText('Entry 1000 payload')).toBeTruthy()
  })

  it('uses stream.maxLineChars in O(1) when unfiltered and falls back to incremental scan when filtered', () => {
    let lineGetterCalls = 0
    const logs = Array.from({ length: 50 }, (_, i) => {
      const entry = {
        id: i + 1,
        timestamp: '2026-12-24T19:00:01.104Z',
        formattedTime: '19:00:01.104',
        type: i % 10 === 0 ? 'stderr' : 'stdout',
        lineLower: `line ${i + 1}`,
      }
      Object.defineProperty(entry, 'line', {
        get: () => {
          lineGetterCalls += 1
          return i === 40 ? 'W'.repeat(120) : `line ${i + 1}`
        },
        enumerable: true,
      })
      return entry
    })
    stream.logs = logs
    stream.errorCount = 5
    stream.maxLineChars = 132

    renderViewer()
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    const spacer = region.querySelector('[data-log-spacer]')
    // 132 * 7.5 + 32 = 1022
    expect(spacer.style.minWidth).toBe('max(100%, 1022px)')
    // Only windowed rows (not all 50) should have had entry.line read during render
    expect(lineGetterCalls).toBeLessThan(50)
  })

  it('coalesces rapid scroll bursts in wrap mode via rAF, avoids per-scroll getBoundingClientRect calls, and cancels pending rAF on unmount', () => {
    const rafQueue = new Map()
    let nextRafId = 1
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue.delete(id)
    })

    const flushRaf = () => {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) {
        cb(performance.now())
      }
    }

    stream.logs = Array.from({ length: 2000 }, (_, i) => ({
      id: i + 1,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${i + 1} wrapped payload ` + 'a'.repeat(80),
      lineLower: `entry ${i + 1} wrapped payload ` + 'a'.repeat(80),
    }))
    stream.errorCount = 0
    stream.evictedCount = 0

    let renderCount = 0
    const onRender = () => { renderCount += 1 }
    const { unmount } = render(
      <ToastProvider>
        <React.Profiler id="log-viewer-wrap-scroll" onRender={onRender}>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </React.Profiler>
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Wrap' }))
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })

    // Prime wrapped height cache by giving mounted rows a measured height and pausing once
    for (const row of region.querySelectorAll('[data-log-row]')) {
      row.getBoundingClientRect = () => ({ top: 0, bottom: 24, height: 24, left: 0, right: 300, width: 300, x: 0, y: 0, toJSON: () => {} })
    }
    region.scrollTop = 26000
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    act(() => { flushRaf() })

    // Spy on getBoundingClientRect across mounted rows during a 30-event rapid scroll burst
    let rectCalls = 0
    for (const row of region.querySelectorAll('[data-log-row]')) {
      row.getBoundingClientRect = () => {
        rectCalls += 1
        return { top: 0, bottom: 24, height: 24, left: 0, right: 300, width: 300, x: 0, y: 0, toJSON: () => {} }
      }
    }

    renderCount = 0
    rectCalls = 0
    // Fire 30 rapid scroll events within a single frame moving from 25900 down to 20000
    for (let i = 1; i <= 30; i += 1) {
      region.scrollTop = 26000 - i * 200
      fireEvent.scroll(region)
    }

    // Leading event applied immediately; the remaining 29 were coalesced into one pending rAF
    expect(renderCount).toBeLessThanOrEqual(2)
    expect(rectCalls).toBe(0)

    act(() => { flushRaf() })
    // Coalesced trailing frame applied once at scrollTop = 20000 (index ~769 -> Entry 770)
    expect(renderCount).toBeLessThanOrEqual(4)
    expect(region.querySelectorAll('[data-log-row]').length).toBeLessThan(60)
    expect(within(region).getByText(/Entry 770 wrapped payload/)).toBeTruthy()

    // Small sub-row scroll within the same window triggers zero React re-renders
    act(() => { flushRaf() })
    renderCount = 0
    region.scrollTop = 20004
    fireEvent.scroll(region)
    act(() => { flushRaf() })
    expect(renderCount).toBe(0)

    // Pending rAF is cancelled on unmount
    region.scrollTop = 19500
    fireEvent.scroll(region)
    expect(rafSpy).toHaveBeenCalled()
    unmount()
    expect(cancelRafSpy).toHaveBeenCalled()
  })

  it('preserves paused wrap-mode anchor across 2,000-line eviction bursts with bounded DOM mounts', () => {
    const makeEntry = (id) => ({
      id,
      timestamp: '2026-12-24T19:00:01.104Z',
      formattedTime: '19:00:01.104',
      type: 'stdout',
      line: `Entry ${String(id).padStart(4, '0')} wrapped payload`,
      lineLower: `entry ${String(id).padStart(4, '0')} wrapped payload`,
    })
    let currentLogs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 1))
    stream.logs = currentLogs
    stream.errorCount = 0
    stream.evictedCount = 0

    let renderCount = 0
    const onRender = () => { renderCount += 1 }
    const { rerender } = render(
      <ToastProvider>
        <React.Profiler id="log-viewer-wrap-evict" onRender={onRender}>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </React.Profiler>
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Wrap' }))
    const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
    Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
    Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })

    region.scrollTop = 26000
    fireEvent.scroll(region)
    expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
    expect(within(region).getByText('Entry 1000 wrapped payload')).toBeTruthy()

    renderCount = 0
    let nextId = 2001
    for (let flush = 1; flush <= 10; flush += 1) {
      const appended = Array.from({ length: 20 }, () => makeEntry(nextId++))
      currentLogs = currentLogs.slice(20).concat(appended)
      stream.logs = currentLogs
      stream.evictedCount = flush * 20
      rerender(
        <ToastProvider>
          <React.Profiler id="log-viewer-wrap-evict" onRender={onRender}>
            <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
          </React.Profiler>
        </ToastProvider>,
      )
    }

    expect(renderCount).toBe(10)
    expect(region.querySelectorAll('[data-log-row]').length).toBeLessThan(60)
    expect(region.scrollTop).toBe(26000 - 200 * 26)
    expect(within(region).getByText('Entry 1000 wrapped payload')).toBeTruthy()
  })

  it('does not let a pending rAF scroll snapshot overwrite a newer anchor after eviction, filter change, or resize', () => {
    const rafQueue = new Map()
    let nextRafId = 1
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
      rafQueue.delete(id)
    })
    const flushRaf = () => {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) {
        cb(performance.now())
      }
    }

    const OriginalResizeObserver = globalThis.ResizeObserver
    const observers = []
    class FakeResizeObserver {
      constructor(callback) {
        this.callback = callback
        this.targets = new Set()
        observers.push(this)
      }
      observe(target) { this.targets.add(target) }
      unobserve(target) { this.targets.delete(target) }
      disconnect() { this.targets.clear() }
      trigger(entries) { this.callback(entries, this) }
    }
    globalThis.ResizeObserver = FakeResizeObserver

    try {
      const makeEntry = (id) => ({
        id,
        timestamp: '2026-12-24T19:00:01.104Z',
        formattedTime: '19:00:01.104',
        type: id % 20 === 0 ? 'stderr' : 'stdout',
        line: `Entry ${String(id).padStart(4, '0')} wrapped payload`,
        lineLower: `entry ${String(id).padStart(4, '0')} wrapped payload`,
      })

      let currentLogs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 1))
      stream.logs = currentLogs
      stream.errorCount = 100
      stream.evictedCount = 0

      let currentWidth = 400
      const { rerender } = render(
        <ToastProvider>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </ToastProvider>,
      )

      fireEvent.click(screen.getByRole('button', { name: 'Wrap' }))
      const region = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
      Object.defineProperty(region, 'scrollHeight', { value: 52022, configurable: true })
      Object.defineProperty(region, 'clientHeight', { value: 512, configurable: true })
      Object.defineProperty(region, 'clientWidth', { get: () => currentWidth, configurable: true })

      // Seed initial width on the container ResizeObserver and give mounted rows a measured height
      const mockRowHeights = () => {
        for (const row of region.querySelectorAll('[data-log-row]')) {
          row.getBoundingClientRect = () => ({ top: 0, bottom: 24, height: 24, left: 0, right: currentWidth, width: currentWidth, x: 0, y: 0, toJSON: () => {} })
        }
      }
      mockRowHeights()
      act(() => {
        for (const obs of observers) {
          if (obs.targets.has(region)) obs.trigger([{ target: region }])
        }
      })

      // 1. Interleaving: pause at #900 (leading scroll arms rAF), then scroll to #1000
      //    (queued in pendingScrollRef), then evict 200 rows BEFORE the rAF callback fires.
      region.scrollTop = 900 * 26
      fireEvent.scroll(region)
      expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
      mockRowHeights()

      // Second scroll within the same frame -> stored in pendingScrollRef (row #1000, scrollTop = 26000)
      region.scrollTop = 1000 * 26
      fireEvent.scroll(region)
      expect(rafQueue.size).toBeGreaterThan(0)

      // Evict 200 rows (IDs 1..200 removed; IDs 201..2200 remain) before rAF flushes
      currentLogs = Array.from({ length: 2000 }, (_, i) => makeEntry(i + 201))
      stream.logs = currentLogs
      stream.evictedCount = 200
      rerender(
        <ToastProvider>
          <LogViewer processName="critical-mass-coinbase" exchange="coinbase" />
        </ToastProvider>,
      )

      // Layout effect re-anchored to Entry 1000 (now at index 799 -> scrollTop = 26000 - 200 * 26 = 20800)
      expect(region.scrollTop).toBe(20800)
      expect(within(region).getByText('Entry 1000 wrapped payload')).toBeTruthy()

      // Flushing the stale rAF callback must NOT jump to Entry 1200 (scrollTop 26000)
      act(() => { flushRaf() })
      expect(region.scrollTop).toBe(20800)
      expect(within(region).getByText('Entry 1000 wrapped payload')).toBeTruthy()
      expect(within(region).queryByText('Entry 1200 wrapped payload')).toBeNull()

      // 2. Interleaving: pending scroll at row #1100 (outside #900's overscan window)
      //    followed by container width resize before rAF fires.
      act(() => { flushRaf() })
      // Leading scroll arms rAF at index 699 (Entry 900)
      region.scrollTop = 699 * 26 + 12
      fireEvent.scroll(region)
      mockRowHeights()
      // Trailing scroll queued for Entry 1100 (index 899 in [201..2200] -> scrollTop = 899 * 26 + 12 = 23386)
      region.scrollTop = 899 * 26 + 12
      fireEvent.scroll(region)

      // Container resizes before rAF fires (clears wrappedHeightsRef and triggers re-anchor)
      currentWidth = 900
      act(() => {
        for (const obs of observers) {
          if (obs.targets.has(region)) obs.trigger([{ target: region }])
        }
      })
      // Flush any pending rAF after resize
      act(() => { flushRaf() })
      expect(screen.getByRole('button', { name: 'Paused · Jump to latest' })).toBeTruthy()
      expect(within(region).getByText('Entry 1100 wrapped payload')).toBeTruthy()

      // 3. Interleaving: pending scroll followed by filter change that shrinks the list
      //    so auto-scroll resumes; flushing the stale rAF must NOT re-pause the viewer.
      act(() => { flushRaf() })
      // Leading scroll arms rAF
      region.scrollTop = 800 * 26
      fireEvent.scroll(region)
      mockRowHeights()
      // Trailing scroll queued in pendingScrollRef
      region.scrollTop = 700 * 26
      fireEvent.scroll(region)

      // Search for a single entry so visibleLogs shrinks to 1 row and auto-scroll resumes
      Object.defineProperty(region, 'scrollHeight', { value: 48, configurable: true })
      const searchInput = screen.getByLabelText('Search logs')
      fireEvent.change(searchInput, { target: { value: 'Entry 2100' } })
      expect(screen.queryByRole('button', { name: /Paused/ })).toBeNull()

      // Flushing stale rAF must NOT overwrite the resumed auto-scroll state
      act(() => { flushRaf() })
      expect(screen.queryByRole('button', { name: /Paused/ })).toBeNull()
      expect(within(region).getByText('Entry 2100 wrapped payload')).toBeTruthy()
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver
    }
  })

  it('defaults to active-pair scope when pair prop is provided, toggles to All exchange logs without clearing search, and resets on pair change', () => {
    stream.logs = [
      { id: 1, timestamp: '2026-12-24T19:00:01.104Z', type: 'stdout', line: '[INFO] [BTC-USDC] L2 order book synchronized' },
      { id: 2, timestamp: '2026-12-24T19:00:02.250Z', type: 'stderr', line: '[ERROR] [BTC-USDC] HTTP 429 rate limit timeout' },
      { id: 3, timestamp: '2026-12-24T19:00:03.500Z', type: 'stdout', line: '[INFO] [ETH-USDC] Quote refresh timeout retry' },
      { id: 4, timestamp: '2026-12-24T19:00:04.819Z', type: 'stderr', line: '[ERROR] Shared Coinbase feed reconnect timeout' },
    ]

    const { rerender } = renderViewer({ pair: 'BTC-USDC' })

    // Defaults to BTC-USDC only and shows filtered subtitle with untagged-events notice and scope-local error count
    expect(screen.getByText('Filtered to BTC-USDC (2 of 4 shared Coinbase lines) · Switch to All Coinbase logs for untagged exchange events.')).toBeTruthy()
    const scopeGroup = screen.getByRole('group', { name: 'Log scope' })
    const pairButton = within(scopeGroup).getByRole('button', { name: 'BTC-USDC only' })
    const allButton = within(scopeGroup).getByRole('button', { name: 'All Coinbase logs' })
    expect(pairButton.getAttribute('aria-pressed')).toBe('true')
    expect(allButton.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('button', { name: 'Errors only (1)' })).toBeTruthy()
    expect(screen.getByText(/L2 order book synchronized/)).toBeTruthy()
    expect(screen.queryByText(/ETH-USDC/)).toBeNull()
    expect(screen.queryByText(/Shared Coinbase feed/)).toBeNull()

    // Combine with search query, then toggle to All Coinbase logs without clearing search
    const searchInput = screen.getByRole('textbox', { name: 'Search logs' })
    fireEvent.change(searchInput, { target: { value: 'timeout' } })
    expect(screen.getByText('1 of 4 lines')).toBeTruthy()
    expect(screen.getByText(/HTTP 429 rate limit timeout/)).toBeTruthy()
    expect(screen.queryByText(/Quote refresh timeout/)).toBeNull()

    fireEvent.click(allButton)
    expect(allButton.getAttribute('aria-pressed')).toBe('true')
    expect(searchInput.value).toBe('timeout')
    expect(screen.getByText('Showing all Coinbase logs, including untagged shared exchange events (4 lines).')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Errors only (2)' })).toBeTruthy()
    expect(screen.getByText('3 of 4 lines')).toBeTruthy()
    expect(screen.getByText(/Quote refresh timeout retry/)).toBeTruthy()
    expect(screen.getByText(/Shared Coinbase feed reconnect timeout/)).toBeTruthy()

    // Changing pair prop resets scope back to active-pair filtering
    fireEvent.change(searchInput, { target: { value: '' } })
    rerender(
      <ToastProvider>
        <LogViewer processName="critical-mass-coinbase" exchange="coinbase" pair="ETH-USDC" />
      </ToastProvider>,
    )
    expect(screen.getByText('Filtered to ETH-USDC (1 of 4 shared Coinbase lines) · Switch to All Coinbase logs for untagged exchange events.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'ETH-USDC only' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(/Quote refresh timeout retry/)).toBeTruthy()
    expect(screen.queryByText(/L2 order book synchronized/)).toBeNull()
  })

  it('uses exact delimited pair matching so BTC-USD never matches BTC-USDC, WBTC-USD, or BTC-USD-PERP', () => {
    const btcUsdMatcher = buildPairLogMatcher('BTC-USD')
    expect(matchesPairLogLine('[info] [btc-usd] order placed', btcUsdMatcher)).toBe(true)
    expect(matchesPairLogLine('[info] [coinbase/btc-usd] synced', btcUsdMatcher)).toBe(true)
    expect(matchesPairLogLine('{"productid":"btc-usd","status":"filled"}', btcUsdMatcher)).toBe(true)
    expect(matchesPairLogLine('[info] [btc-usdc] order placed', btcUsdMatcher)).toBe(false)
    expect(matchesPairLogLine('[error] [btc-usdt] rate limited', btcUsdMatcher)).toBe(false)
    expect(matchesPairLogLine('[info] [wbtc-usd] order placed', btcUsdMatcher)).toBe(false)
    expect(matchesPairLogLine('[info] [btc-usd-perp] funding tick', btcUsdMatcher)).toBe(false)

    const geminiMatcher = buildPairLogMatcher('BTCUSD')
    expect(matchesPairLogLine('[info] [btcusd] fill recorded', geminiMatcher)).toBe(true)
    expect(matchesPairLogLine('[info] [btcusdc] fill recorded', geminiMatcher)).toBe(false)
    expect(matchesPairLogLine('[info] [wbtcusd] fill recorded', geminiMatcher)).toBe(false)

    const cryptocomMatcher = buildPairLogMatcher('BTC_USD')
    expect(matchesPairLogLine('[info] [btc_usd] fill recorded', cryptocomMatcher)).toBe(true)
    expect(matchesPairLogLine('[info] [btc_usdc] fill recorded', cryptocomMatcher)).toBe(false)
    expect(matchesPairLogLine('[info] [btc_usdt] fill recorded', cryptocomMatcher)).toBe(false)
    expect(matchesPairLogLine('[info] [wbtc_usd] fill recorded', cryptocomMatcher)).toBe(false)

    stream.logs = [
      { id: 1, timestamp: '2026-12-24T19:00:01.104Z', type: 'stdout', line: '[INFO] [BTC-USD] Buy limit placed at 95000' },
      { id: 2, timestamp: '2026-12-24T19:00:02.250Z', type: 'stderr', line: '[ERROR] [BTC-USDC] Order rejected: insufficient funds' },
      { id: 3, timestamp: '2026-12-24T19:00:03.500Z', type: 'stdout', line: '[INFO] [WBTC-USD] Spread check skipped' },
      { id: 4, timestamp: '2026-12-24T19:00:04.819Z', type: 'stderr', line: '[ERROR] Shared Coinbase WebSocket reconnecting' },
    ]

    renderViewer({ pair: 'BTC-USD' })

    // Only exact BTC-USD line is shown; BTC-USDC error is NOT misattributed to BTC-USD
    expect(screen.getByText('Filtered to BTC-USD (1 of 4 shared Coinbase lines) · Switch to All Coinbase logs for untagged exchange events.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Errors only (0)' })).toBeTruthy()
    expect(screen.getByText(/Buy limit placed at 95000/)).toBeTruthy()
    expect(screen.queryByText(/BTC-USDC/)).toBeNull()
    expect(screen.queryByText(/WBTC-USD/)).toBeNull()
    expect(screen.queryByText(/Shared Coinbase WebSocket reconnecting/)).toBeNull()

    // Switching to All Coinbase logs reveals both BTC-USDC and untagged shared exchange errors
    fireEvent.click(screen.getByRole('button', { name: 'All Coinbase logs' }))
    expect(screen.getByRole('button', { name: 'Errors only (2)' })).toBeTruthy()
    expect(screen.getByText(/Order rejected: insufficient funds/)).toBeTruthy()
    expect(screen.getByText(/Shared Coinbase WebSocket reconnecting/)).toBeTruthy()
  })
})
