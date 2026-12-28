import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import UpDipHeld from '../src/components/updown/UpDipHeld.jsx'

const api = vi.hoisted(() => ({ put: vi.fn(), del: vi.fn() }))
vi.mock('../src/utils/apiClient', () => ({
  apiPut: api.put, apiDelete: api.del,
  describeMutationFailure: (res, fallback) => res.data?.error || fallback,
  formatMutationFailure: (res, fallback) => res.data?.error || fallback,
}))
afterEach(() => { vi.clearAllMocks() })

const held = { contract: { floor: 59800, ceiling: 61800, expiryDate: '2026-11-28' }, contracts: 1, cost: 751.99, entryPrice: 61300, pnl: 33.52,
  decision: { action: 'EXIT', reasons: ['up 4.46% of cost after fees'] } }

const contract = { stop: '59800', target: '61800', range: '2000', direction: 'Up', expiry: '2099-11-28T09:00:00Z' }

it('uses the saved Up contract bounds and expiry when tracking a fill', async () => {
  api.put.mockResolvedValue({ ok: true, data: { success: true } })
  const onChange = vi.fn()
  render(<UpDipHeld held={null} contract={contract} onChange={onChange} />)
  expect(screen.queryByLabelText(/floor/i)).toBeNull()
  expect(screen.queryByLabelText(/range/i)).toBeNull()
  fireEvent.change(screen.getByLabelText(/contracts/i), { target: { value: '1' } })
  fireEvent.change(screen.getByLabelText(/total cost/i), { target: { value: '751.99' } })
  fireEvent.click(screen.getByRole('button', { name: /track/i }))
  await waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(api.put).toHaveBeenCalledWith('/api/updown/up-dip/held', { floor: 59800, ceiling: 61800, expiry: Date.parse(contract.expiry), contracts: 1, cost: 751.99 })
  expect(screen.getByRole('status').textContent).toBe('Contract tracked')
})

it('shows the server reason when a fill is rejected', async () => {
  api.put.mockResolvedValue({ ok: false, data: { error: 'contracts must be a whole number of at least 1' } })
  render(<UpDipHeld held={null} contract={contract} onChange={() => {}} />)
  fireEvent.change(screen.getByLabelText(/total cost/i), { target: { value: '751.99' } })
  fireEvent.click(screen.getByRole('button', { name: /track/i }))
  expect((await screen.findByRole('alert')).textContent).toContain('contracts must be')
})

it('shows the exit call on the operator contract and clears it', async () => {
  api.del.mockResolvedValue({ ok: true, data: { success: true } })
  const onChange = vi.fn()
  render(<UpDipHeld held={held} onChange={onChange} />)
  expect(screen.getByTestId('up-dip-held').textContent).toContain('Exit position')
  expect(screen.getByTestId('up-dip-held').textContent).not.toContain('EXIT')
  expect(screen.getByTestId('up-dip-held').textContent).toContain('33.52')
  fireEvent.click(screen.getByRole('button', { name: /clear/i }))
  await waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(api.del).toHaveBeenCalledWith('/api/updown/up-dip/held')
  expect(screen.getByRole('status').textContent).toBe('Contract cleared')
})

it('shows no P&L while candles are stale', () => {
  render(<UpDipHeld held={{ ...held, pnl: null, decision: { action: 'STALE', reasons: ['no fresh candles'] } }} onChange={() => {}} />)
  expect(screen.getByTestId('up-dip-held').textContent).toContain('---')
})

it('shows what closing would pay after the spread, and the figure before it', () => {
  render(<UpDipHeld held={{ ...held, pnl: 16.02, pnlBeforeSpread: 33.52, halfSpread: 35 }} onChange={() => {}} />)
  const text = screen.getByTestId('up-dip-held').textContent
  expect(text).toContain('+$16.02')
  expect(text).toContain('+$33.52 before the $35 spread')
})

it('says nothing about a spread it was not given', () => {
  render(<UpDipHeld held={held} onChange={() => {}} />)
  expect(screen.getByTestId('up-dip-held').textContent).not.toContain('spread')
})
