import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import PositionTracker from '../src/components/updown/PositionTracker.jsx'

const saved = { entryPrice: 100000, contracts: 2, direction: 'up' }

it('keeps the headline P&L on the saved position and labels unsaved edits as a preview', async () => {
  render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh />)
  const headline = screen.getByText('Unrealized P&L').parentElement.textContent
  expect(headline).not.toBe('')
  expect(screen.queryByText(/Preview \(unsaved\)/)).toBeNull()

  fireEvent.change(screen.getByLabelText(/entry price/i), { target: { value: '90000' } })

  expect(screen.getByText('Unrealized P&L').parentElement.textContent).toBe(headline)
  expect(screen.getByText(/Preview \(unsaved\)/).parentElement.textContent).not.toBe(headline)
})
