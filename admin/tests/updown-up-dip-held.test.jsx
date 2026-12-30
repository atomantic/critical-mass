import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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

it('shows Tracking... while saving a tracked fill', async () => {
  let finish
  api.put.mockReturnValue(new Promise(resolve => { finish = resolve }))
  render(<UpDipHeld held={null} contract={contract} onChange={() => {}} />)
  fireEvent.change(screen.getByLabelText(/total cost/i), { target: { value: '751.99' } })
  fireEvent.click(screen.getByRole('button', { name: /track for up dip exit advice/i }))
  expect(screen.getByRole('button', { name: 'Tracking...' })).toBeTruthy()
  await act(async () => { finish({ ok: true, data: { success: true } }) })
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Contract tracked'))
})

it('shows the exit call on the operator contract and clears it after confirmation', async () => {
  let finish
  api.del.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const onChange = vi.fn()
  render(<UpDipHeld held={held} onChange={onChange} />)
  expect(screen.getByTestId('up-dip-held').textContent).toContain('Exit position')
  expect(screen.getByTestId('up-dip-held').textContent).not.toContain('EXIT')
  expect(screen.getByTestId('up-dip-held').textContent).toContain('33.52')
  fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))
  expect(api.del).not.toHaveBeenCalled()
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('Clear tracked contract?')
  expect(dialog.textContent).toContain('Up 59.8k–61.8k ×1 (cost $751.99, exp 2026-11-28)')
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).hasAttribute('data-dialog-initial-focus')).toBe(true)
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear contract' }))
  expect(within(dialog).getByRole('button', { name: 'Clearing...' })).toBeTruthy()
  await act(async () => { finish({ ok: true, data: { success: true } }) })
  await waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(api.del).toHaveBeenCalledWith('/api/updown/up-dip/held')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('status').textContent).toBe('Contract cleared')
})

it('keeps the clear confirmation open and shows a formatted error when clearing fails', async () => {
  api.del.mockRejectedValue(new Error('IPC not connected (coinbase)'))
  render(<UpDipHeld held={held} onChange={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear contract' }))
  const alert = await within(dialog).findByRole('alert')
  expect(alert.textContent).toContain('Coinbase engine is offline')
  expect(alert.textContent).not.toContain('IPC not connected')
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

it('does not retarget or clear a newer contract if held changes while confirmation is open', () => {
  const heldA = { ...held, openedAt: 1000 }
  const heldB = {
    contract: { floor: 60200, ceiling: 62200, expiryDate: '2026-12-05' },
    contracts: 2,
    cost: 1400,
    entryPrice: 61600,
    pnl: -12.5,
    openedAt: 2000,
    decision: { action: 'HOLD', reasons: ['holding'] },
  }
  const { rerender } = render(<UpDipHeld held={heldA} onChange={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('Up 59.8k–61.8k ×1 (cost $751.99, exp 2026-11-28)')

  rerender(<UpDipHeld held={heldB} onChange={() => {}} />)
  expect(dialog.textContent).toContain('Up 59.8k–61.8k ×1 (cost $751.99, exp 2026-11-28)')
  expect(dialog.textContent).not.toContain('60.2k–62.2k')
  expect(within(dialog).getByRole('alert').textContent).toMatch(/tracked contract changed/i)
  const confirmBtn = within(dialog).getByRole('button', { name: 'Clear contract' })
  expect(confirmBtn.disabled).toBe(true)
  fireEvent.click(confirmBtn)
  expect(api.del).not.toHaveBeenCalled()

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps confirmation active across live P&L updates for the same contract and sends openedAt on delete', async () => {
  api.del.mockResolvedValue({ ok: true, data: { success: true } })
  const onChange = vi.fn()
  const heldA = { ...held, openedAt: 1700000000000 }
  const { rerender } = render(<UpDipHeld held={heldA} onChange={onChange} />)
  fireEvent.click(screen.getByRole('button', { name: /^clear$/i }))

  rerender(<UpDipHeld held={{ ...heldA, pnl: 45.1, decision: { action: 'HOLD', reasons: ['live tick'] } }} onChange={onChange} />)
  const dialog = screen.getByRole('dialog')
  const confirmBtn = within(dialog).getByRole('button', { name: 'Clear contract' })
  expect(confirmBtn.disabled).toBe(false)
  fireEvent.click(confirmBtn)
  await waitFor(() => expect(onChange).toHaveBeenCalled())
  expect(api.del).toHaveBeenCalledWith('/api/updown/up-dip/held?openedAt=1700000000000')
})

it('validates contracts and total cost inline on blur and submit instead of silently disabling Track', () => {
  render(<UpDipHeld held={null} contract={contract} onChange={() => {}} />)

  const statusRegion = screen.getByRole('status')
  expect(statusRegion.className).toContain('sr-only')
  expect(statusRegion.textContent).toBe('')

  const trackBtn = screen.getByRole('button', { name: /track for up dip exit advice/i })
  expect(trackBtn.disabled).toBe(false)

  // Submit with empty total cost shows inline error and skips API call
  fireEvent.click(trackBtn)
  expect(api.put).not.toHaveBeenCalled()
  expect(screen.getByText(/enter a positive cost/i)).toBeTruthy()
  expect(screen.getByLabelText(/total cost/i).getAttribute('aria-invalid')).toBe('true')

  // Invalid contracts on blur shows inline error
  const contractsInput = screen.getByLabelText(/contracts/i)
  fireEvent.change(contractsInput, { target: { value: '0' } })
  fireEvent.blur(contractsInput)
  expect(screen.getByText(/enter a whole number of at least 1/i)).toBeTruthy()
  expect(contractsInput.getAttribute('aria-invalid')).toBe('true')

  // Fixing values clears errors
  fireEvent.change(contractsInput, { target: { value: '2' } })
  fireEvent.blur(contractsInput)
  expect(screen.queryByText(/enter a whole number of at least 1/i)).toBeNull()
})
