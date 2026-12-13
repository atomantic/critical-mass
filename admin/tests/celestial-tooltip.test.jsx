import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import CelestialTooltip from '../src/components/celestial/CelestialTooltip'
import { createLivePrice } from '../src/components/celestial/livePrice'
import { bodyPropsEqual } from '../src/components/celestial/celestialConstants'

vi.mock('../src/components/celestial/Html', () => ({ default: ({ children }) => children }))

const body = { id: 'body-1', tier: 'moon', assetQty: 0.01, costBasis: 500, avgPrice: 50000, tpPrice: 52000, tpPercent: '4.00' }

it('says "No sell order" for a body without a tpOrderId, even with a stale TP price', () => {
  render(<CelestialTooltip body={body} />)
  expect(screen.getByText('No sell order')).toBeTruthy()
  expect(screen.queryByText(/TP:/)).toBeNull()
})

it('shows the TP line when the body has a resting order', () => {
  render(<CelestialTooltip body={{ ...body, tpOrderId: 'tp-1' }} />)
  expect(screen.getByText(/TP:/)).toBeTruthy()
  expect(screen.queryByText('No sell order')).toBeNull()
})

it('re-renders a body when its sell order disappears', () => {
  expect(bodyPropsEqual({ body: { ...body, tpOrderId: 'tp-1' } }, { body })).toBe(false)
})

// Issue #3080: unrealized P&L and distance to TP at the live price, target mode, buy count and age.
describe('live tooltip lines', () => {
  const NOW = Date.parse('2026-12-01T12:00:00Z')
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => vi.useRealTimers())

  const liveBody = {
    ...body,
    tpOrderId: 'tp-1',
    targetMode: 'recovery',
    recovery: { source: 'stranded' },
    buyOrders: [{ orderId: 'b1' }, { orderId: 'b2' }, { orderId: 'b3' }],
    createdAt: NOW - 3 * 86_400_000 - 3_600_000,
  }

  it('shows unrealized P&L, distance to TP, target mode, buys and age', () => {
    render(<CelestialTooltip body={liveBody} livePrice={createLivePrice(51000)} />)
    // 0.01 × 51,000 − 500 = +$10.00
    expect(screen.getByText('Unrealized:').textContent).toContain('+$10.00')
    expect(screen.getByText(/To TP:/).textContent).toContain('+1.96%')
    expect(screen.getByText(/Target:/).textContent).toContain('Recovery (stranded)')
    expect(screen.getByText('3 buys · age 3d')).toBeTruthy()
  })

  it('follows the live price and says when the price is at target', () => {
    const live = createLivePrice(49000)
    render(<CelestialTooltip body={{ ...liveBody, targetMode: 'manual', buyOrders: [{ orderId: 'b1' }], createdAt: NOW - 2 * 3_600_000 }} livePrice={live} />)
    expect(screen.getByText('Unrealized:').textContent).toContain('-$10.00')
    expect(screen.getByText(/Target:/).textContent).toContain('Manual')
    expect(screen.getByText('1 buy · age 2h')).toBeTruthy()
    act(() => live.set(52500))
    expect(screen.getByText('Unrealized:').textContent).toContain('+$25.00')
    expect(screen.getByText(/To TP:/).textContent).toContain('at target')
  })

  it('keeps the age current while the price stays flat', () => {
    render(<CelestialTooltip body={{ ...liveBody, buyOrders: [], createdAt: NOW - 50 * 60_000 }} livePrice={createLivePrice(51000)} />)
    expect(screen.getByText('age 50m')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(20 * 60_000) })
    expect(screen.getByText('age 1h')).toBeTruthy()
  })

  it('labels unrealized P&L in the fund\'s quote currency', () => {
    render(<CelestialTooltip body={liveBody} quoteCurrency="EUR" livePrice={createLivePrice(51000)} />)
    const line = screen.getByText('Unrealized:').textContent
    expect(line).toContain('EUR')
    expect(line).not.toContain('$')
  })

  it('shows a dash for unrealized P&L while the price is unknown', () => {
    render(<CelestialTooltip body={liveBody} livePrice={createLivePrice(0)} />)
    expect(screen.getByText('Unrealized:').textContent).toContain('—')
    expect(screen.queryByText(/To TP:/)).toBeNull()
  })
})
