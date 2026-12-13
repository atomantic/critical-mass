import React from 'react'
import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import CelestialTooltip from '../src/components/celestial/CelestialTooltip'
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
