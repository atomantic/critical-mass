import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import TimeframeGrid from '../src/components/updown/TimeframeGrid'

it('describes the timeframe panel with the number of timeframes it actually lists', () => {
  render(<TimeframeGrid indicators={{ timeframes: {} }} tickMomentum={null} />)
  const listed = ['1w', '1d', '4h', '2h', '1h', '30m', '15m', '10m', '5m', '3m', '1m'].filter(key => screen.queryByText(key))
  expect(listed).toHaveLength(11)
  fireEvent.click(screen.getByRole('button', { name: 'Timeframe alignment info' }))
  expect(screen.getByRole('tooltip').textContent).toContain(`across ${listed.length} timeframes`)
})
