import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import LiveStatusBar from '../src/components/regime/LiveStatusBar'

// Issue #586: the "Since Last Entry" tile treats a missing/zero lastEntryTime as
// "no entries yet" instead of measuring from the Unix epoch.
vi.mock('../src/components/regime/EntryStatusCard', () => ({ default: () => null }))
vi.mock('../src/components/regime/CurrentRegimeCard', () => ({ default: () => null }))
vi.mock('../src/components/regime/EntryModeCard', () => ({ default: () => null }))
afterEach(() => { vi.useRealTimers() })

const mount = (position) => render(<LiveStatusBar
  asset="BTC" market={{ lastPrice: 100 }} position={position} config={{}} prevPrice={100} health={{}} regime={{}}
/>)
const tile = () => screen.getByText('Since Last Entry').parentElement

it.each([[0], [null], [undefined]])('shows a dash and "No entries yet" for lastEntryTime %s, keeping the tile mounted', (lastEntryTime) => {
  const { container } = mount({ lastEntryTime })
  expect(container.querySelector('.col-span-1:empty')).toBeNull()
  expect(tile().textContent).toContain('—')
  expect(tile().textContent).toContain('No entries yet')
  expect(tile().textContent).not.toMatch(/\d{4,}h/)
})

it('formats the elapsed duration for a real past entry time', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
  mount({ lastEntryTime: Date.now() - (2 * 60 + 15) * 60 * 1000 })
  expect(tile().textContent).toContain('2h 15m')
  expect(tile().textContent).not.toContain('No entries yet')
})

it('does not flash ▲ on initial render when prevPrice is null or undefined, and reflects real moves', () => {
  const { rerender } = render(<LiveStatusBar
    asset="BTC" market={{ lastPrice: 65000 }} position={{}} config={{}} prevPrice={null} health={{}} regime={{}}
  />)
  expect(screen.queryByText('▲')).toBeNull()
  expect(screen.queryByText('▼')).toBeNull()
  expect(screen.getByText('$65,000.00').className).toContain('text-white')

  rerender(<LiveStatusBar
    asset="BTC" market={{ lastPrice: 65000 }} position={{}} config={{}} prevPrice={undefined} health={{}} regime={{}}
  />)
  expect(screen.queryByText('▲')).toBeNull()

  rerender(<LiveStatusBar
    asset="BTC" market={{ lastPrice: 65100 }} position={{}} config={{}} prevPrice={65000} health={{}} regime={{}}
  />)
  expect(screen.getByText('▲').className).toContain('text-green-400')

  rerender(<LiveStatusBar
    asset="BTC" market={{ lastPrice: 64900 }} position={{}} config={{}} prevPrice={65100} health={{}} regime={{}}
  />)
  expect(screen.getByText('▼').className).toContain('text-red-400')
})

it('counts the Max Interval Timer down to the wait in force, falling back to the configured one', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
  const position = { lastEntryTime: Date.now() - 60 * 60 * 1000 }
  const timer = () => screen.getByText('Max Interval Timer').parentElement
  const { rerender } = render(<LiveStatusBar
    asset="BTC" market={{ lastPrice: 100 }} position={position} config={{ maxIntervalMs: 2 * 60 * 60 * 1000 }}
    prevPrice={100} health={{}} regime={{}} maxIntervalMs={8 * 60 * 60 * 1000}
  />)
  // Cash Pacing stretched the 2-hour wait to 8 hours: 7 hours remain, not 1.
  expect(timer().textContent).toContain('420:00')
  expect(timer().textContent).not.toContain('Ready')

  rerender(<LiveStatusBar
    asset="BTC" market={{ lastPrice: 100 }} position={position} config={{ maxIntervalMs: 2 * 60 * 60 * 1000 }}
    prevPrice={100} health={{}} regime={{}}
  />)
  expect(timer().textContent).toContain('Timer60:00')
})
