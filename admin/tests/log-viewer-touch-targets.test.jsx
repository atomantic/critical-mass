import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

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

it('keeps the process-name connection state for gateway logs', () => {
  stream.terminal = null
  render(<LogViewer processName="critical-mass" />)

  expect(screen.queryByRole('heading', { name: 'Exchange Engine Logs' })).toBeNull()
  expect(screen.getByText('Connecting to critical-mass...')).toBeTruthy()
})

it('gives the LogViewer toolbar buttons touch-sized targets that reset only for fine pointers on desktop', () => {
  stream.terminal = { reason: 'exited' }
  render(<LogViewer processName="test-process" />)
  for (const name of ['Retry', 'Clear', 'Flush', 'Fullscreen']) {
    const button = screen.getByRole('button', { name })
    expect(button.className).toContain('min-h-11')
    expect(button.className).toContain('min-w-11')
    expect(button.className).toContain('md:pointer-fine:min-h-0')
    expect(button.className).toContain('md:pointer-fine:min-w-0')
  }
})
