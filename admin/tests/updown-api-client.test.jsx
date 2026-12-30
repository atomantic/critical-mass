import { expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import PositionTracker from '../src/components/updown/PositionTracker.jsx'
import SignalPanel from '../src/components/updown/SignalPanel.jsx'
import { mockApi } from './fixtures/vitestApi'


const trackerProps = { initialPosition: { entryPrice: 100, contracts: 2, direction: 'up' }, currentPrice: 101, priceFresh: true }

it('announces confirmed tracker saves and clears in the same live region', async () => {
  mockApi(['DELETE /api/updown/position', 'PUT /api/updown/position'], async () => Response.json({ success: true }))
  render(<PositionTracker {...trackerProps} />)
  const status = screen.getAllByRole('status').find(el => el.getAttribute('aria-live') === 'polite')
  expect(status.textContent).toBe('')
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(status.textContent).toBe('Position tracker saved.'))
  fireEvent.click(screen.getByRole('button', { name: 'Clear tracker' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear tracker' }))
  await waitFor(() => expect(status.textContent).toBe('Position tracker cleared.'))
})

it('shows plain-language outage copy when saving the tracker gets a proxy HTML page', async () => {
  mockApi(['PUT /api/updown/position'], async () => new Response('Invalid JSON', { status: 502 }))
  render(<PositionTracker {...trackerProps} />)
  fireEvent.click(screen.getByRole('button', { name: /Save/ }))
  const alertText = (await screen.findByRole('alert')).textContent
  expect(alertText).toContain('temporarily unavailable')
  expect(alertText).not.toContain('HTTP 502')
})

it('says the save may have reached the server when the reply never arrived', async () => {
  mockApi(['PUT /api/updown/position'], async () => { throw new TypeError('Failed to fetch') })
  render(<PositionTracker {...trackerProps} />)
  fireEvent.click(screen.getByRole('button', { name: /Save/ }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/Failed to fetch.*may have reached the server/)
})

it('renders signal history from status without making a second request', () => {
  const api = mockApi([], async () => new Response('Unexpected request'))
  render(<SignalPanel signal={null} signalHistory={[{ timestamp: 1, action: 'OPEN', confidence: 0.8 }]} />)
  expect(screen.getByText('Signal History')).toBeTruthy()
  expect(screen.getByText('OPEN')).toBeTruthy()
  expect(api.calls).toHaveLength(0)
})

it('shows signed positive unrealized P&L and rejects blank or non-positive PositionTracker submits', () => {
  const api = mockApi(['PUT /api/updown/position'], async () => Response.json({ success: true }))
  const { unmount } = render(<PositionTracker {...trackerProps} />)
  expect(screen.getByText(/\+\$0\.02 \(\+1\.00%\)/)).toBeTruthy()
  unmount()

  render(<PositionTracker initialPosition={null} currentPrice={101} priceFresh />)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(screen.getByRole('alert').textContent).toMatch(/entry price/i)
  expect(api.calls).toHaveLength(0)

  fireEvent.change(screen.getByLabelText('Entry Price ($)'), { target: { value: '97500' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(screen.getByRole('alert').textContent).toMatch(/contracts/i)
  expect(api.calls).toHaveLength(0)
})
