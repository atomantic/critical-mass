import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

const { stream } = vi.hoisted(() => ({
  stream: { logs: [], subscribed: false, clear: () => {}, flush: () => {}, flushing: false, flushResult: null, terminal: { reason: 'exited' }, retry: () => {}, processName: null },
}))
vi.mock('../src/hooks/useLogStream', () => ({
  useLogStream: (processName) => {
    stream.processName = processName
    return stream
  },
}))

import LogViewer from '../src/components/LogViewer'

it('labels fund logs as the shared exchange engine stream without changing the process subscription', () => {
  stream.terminal = null
  render(<LogViewer processName="critical-mass-coinbase" exchange="coinbase" />)

  expect(screen.getByRole('heading', { name: 'Exchange Engine Logs' })).toBeTruthy()
  expect(screen.getByText('Shared stream across every Coinbase pair on this exchange.')).toBeTruthy()
  expect(screen.getByText('Connecting to the shared Coinbase exchange engine log...')).toBeTruthy()
  expect(stream.processName).toBe('critical-mass-coinbase')
})

it('uses a plain Gateway label for the gateway connecting state', () => {
  stream.terminal = null
  render(<LogViewer processName="critical-mass" />)

  expect(screen.queryByRole('heading', { name: 'Exchange Engine Logs' })).toBeNull()
  expect(screen.getByText('Connecting to Gateway logs...')).toBeTruthy()
})

it('gives the LogViewer toolbar buttons touch-sized targets that reset only for fine pointers on desktop', () => {
  stream.terminal = { reason: 'exited' }
  render(<LogViewer processName="test-process" />)
  for (const name of ['Retry', 'Clear view', 'Fullscreen', 'More']) {
    const button = screen.getByRole('button', { name })
    expect(button.className).toContain('min-h-11')
    expect(button.className).toContain('min-w-11')
    expect(button.className).toContain('md:pointer-fine:min-h-6')
    expect(button.className).toContain('md:pointer-fine:min-w-6')
  }
  expect(screen.queryByRole('button', { name: 'Flush' })).toBeNull()
})

it('exposes a keyboard-focusable log region with an accessible name for gateway and engine logs', () => {
  stream.terminal = null
  const { unmount } = render(<LogViewer processName="critical-mass" />)

  const gatewayRegion = screen.getByRole('region', { name: 'Gateway log output' })
  expect(gatewayRegion.tabIndex).toBe(0)
  expect(gatewayRegion.className).toContain('focus-visible:ring-2')
  unmount()

  render(<LogViewer processName="critical-mass-coinbase" exchange="coinbase" />)
  const engineRegion = screen.getByRole('region', { name: 'Coinbase exchange engine log output' })
  expect(engineRegion.tabIndex).toBe(0)
  expect(engineRegion.className).toContain('focus-visible:ring-2')
})

it('opens fullscreen logs in a native modal dialog, closes on Escape or Close, and restores focus to Fullscreen', () => {
  stream.terminal = null
  render(<LogViewer processName="critical-mass" />)

  const fullscreenButton = screen.getByRole('button', { name: 'Fullscreen' })
  fullscreenButton.focus()
  fireEvent.click(fullscreenButton)

  const dialog = screen.getByRole('dialog', { name: 'Gateway Logs' })
  expect(dialog.tagName).toBe('DIALOG')
  expect(dialog.open).toBe(true)
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close' }))

  // Escape dismissal restores focus to the newly mounted inline Fullscreen button.
  act(() => {
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    dialog.close()
  })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fullscreen' }))

  // Clicking Close also closes the dialog and restores focus to Fullscreen.
  fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
  const reopened = screen.getByRole('dialog', { name: 'Gateway Logs' })
  fireEvent.click(within(reopened).getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fullscreen' }))
})

it('labels the fullscreen dialog for exchange engine logs', () => {
  stream.terminal = null
  render(<LogViewer processName="critical-mass-gemini" exchange="gemini" />)

  fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
  const dialog = screen.getByRole('dialog', { name: 'Gemini Exchange Engine Logs' })
  expect(dialog.tagName).toBe('DIALOG')
  expect(dialog.open).toBe(true)
})
