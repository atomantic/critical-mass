import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import LogViewer from '../src/components/LogViewer'
import { ToastProvider } from '../src/components/ui/Toast'
import { fakeRealtime } from './fixtures/fakeRealtime'

const renderViewer = (props = {}) => render(
  <ToastProvider>
    <LogViewer processName="critical-mass" {...props} />
  </ToastProvider>,
)

describe('LogViewer error recovery and flush confirmation', () => {
  let consoleErrorSpy

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    vi.restoreAllMocks()
  })

  it('displays the logs:error reason with an active Retry button and recovers when retried', () => {
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    renderViewer({ processName: 'critical-mass-coinbase', exchange: 'coinbase' })

    const subscribeFrames = () => socket.frames.filter(f => f.t === 'event' && f.e === 'logs:subscribe')
    expect(subscribeFrames()).toHaveLength(1)

    act(() => socket.emit('logs:error', { error: 'Invalid process: critical-mass-coinbase' }))

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Error: Invalid process: critical-mass-coinbase')
    const retryButton = within(alert).getByRole('button', { name: 'Retry' })
    expect(retryButton.disabled).toBe(false)

    fireEvent.click(retryButton)
    expect(subscribeFrames()).toHaveLength(2)
    expect(screen.queryByRole('alert')).toBeNull()

    act(() => socket.emit('logs:subscribed', { processName: 'critical-mass-coinbase' }))
    expect(screen.getByText('Streaming')).toBeTruthy()
  })

  it('settles an in-flight delete as failed if logs:error arrives', () => {
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    renderViewer({ processName: 'critical-mass' })

    act(() => socket.emit('logs:subscribed', { processName: 'critical-mass' }))

    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete saved logs/ }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete saved logs' }))

    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    const busyItem = screen.getByRole('menuitem', { name: /Deleting saved logs/ })
    expect(busyItem.getAttribute('aria-disabled')).toBe('true')
    expect(busyItem.textContent).toContain('Deletion in progress')

    act(() => socket.emit('logs:error', { error: 'Invalid process: critical-mass' }))

    const readyItem = screen.getByRole('menuitem', { name: /Delete saved logs/ })
    expect(readyItem.getAttribute('aria-disabled')).toBeNull()
    expect(screen.getByText(/Failed to delete saved logs for Gateway: Invalid process: critical-mass/)).toBeTruthy()
  })

  it('opens ConfirmDialog naming the service from More -> Delete saved logs, leaves logs untouched on Cancel, and emits logs:flush on Confirm', () => {
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    renderViewer({ processName: 'critical-mass' })

    act(() => socket.emit('logs:subscribed', { processName: 'critical-mass' }))

    const flushFrames = () => socket.frames.filter(f => f.t === 'event' && f.e === 'logs:flush')
    expect(screen.queryByRole('button', { name: 'Flush' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('separator')).toBeTruthy()
    const deleteItem = within(menu).getByRole('menuitem', { name: /Delete saved logs/ })
    expect(deleteItem.getAttribute('aria-disabled')).toBeNull()

    // Clicking Delete saved logs opens ConfirmDialog instead of flushing immediately.
    fireEvent.click(deleteItem)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(flushFrames()).toHaveLength(0)

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Delete saved logs for Gateway?')).toBeTruthy()
    expect(dialog.textContent).toContain('Gateway')
    expect(dialog.textContent).not.toContain('critical-mass')
    expect(dialog.textContent).not.toContain('PM2')
    expect(dialog.textContent).not.toMatch(/\.gz|logs folder|\bclear/i)
    expect(dialog.textContent).toMatch(/permanently removes active server log lines/i)
    expect(dialog.textContent).toMatch(/archived backups stay intact/i)

    // Cancelling leaves logs untouched.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(flushFrames()).toHaveLength(0)

    // Confirming closes the dialog and emits logs:flush.
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete saved logs/ }))
    const reopened = screen.getByRole('dialog')
    fireEvent.click(within(reopened).getByRole('button', { name: 'Delete saved logs' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(flushFrames()).toHaveLength(1)
    expect(flushFrames()[0].p).toEqual({ processName: 'critical-mass', requestId: expect.any(Number) })
  })

  it('disables Delete saved logs with a clear reason while disconnected and blocks confirm if socket drops mid-dialog', () => {
    const socket = fakeRealtime({ shared: true, startConnected: false, autoConnect: false })
    renderViewer({ processName: 'critical-mass' })

    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    const deleteItem = screen.getByRole('menuitem', { name: /Delete saved logs/ })
    expect(deleteItem.getAttribute('aria-disabled')).toBe('true')
    expect(deleteItem.textContent).toMatch(/reconnect to the gateway to delete saved logs/i)
    expect(deleteItem.getAttribute('title')).toMatch(/reconnect to the gateway/i)

    fireEvent.click(deleteItem)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(socket.frames.filter(f => f.t === 'event' && f.e === 'logs:flush')).toHaveLength(0)

    // Connect, open ConfirmDialog, then drop the socket while the dialog is open.
    act(() => socket.latest().accept())
    expect(screen.getByRole('menuitem', { name: /Delete saved logs/ }).getAttribute('aria-disabled')).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: /Delete saved logs/ }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('button', { name: 'Delete saved logs' }).disabled).toBe(false)

    act(() => socket.latest().fail())
    expect(within(dialog).getByRole('button', { name: 'Delete saved logs' }).disabled).toBe(true)
    expect(within(dialog).getByRole('alert').textContent).toMatch(/disconnected from the gateway/i)
  })

  it('formats caught clipboard exceptions through formatOperatorErrorText with a plain-language fallback', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true, autoConnect: false })
    const writeText = vi.fn().mockRejectedValueOnce(new Error('IPC connection closed (coinbase)'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    renderViewer({ processName: 'critical-mass-coinbase', exchange: 'coinbase' })
    act(() => {
      socket.emit('logs:subscribed', { processName: 'critical-mass-coinbase' })
      socket.emit('logs:line', {
        processName: 'critical-mass-coinbase',
        line: 'Engine ready',
        type: 'stdout',
        timestamp: '2026-10-20T12:00:00Z',
      })
    })
    await screen.findByText('1 line')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
      await Promise.resolve()
    })

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Coinbase engine is offline')
    expect(alert.textContent).not.toContain('IPC connection closed (coinbase)')
  })
})
