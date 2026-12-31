import React from 'react'
import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import PositionTracker from '../src/components/updown/PositionTracker.jsx'
import { renderWithToasts } from './renderWithToasts'
import { mockApi } from './fixtures/vitestApi'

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

it('immediately updates Unrealized P&L, hides the unsaved preview, and notifies parent on Save', async () => {
  const api = mockApi(['PUT /api/updown/position'], async () => Response.json({ success: true }))
  const onPositionChange = vi.fn()
  render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh onPositionChange={onPositionChange} />)

  const originalHeadline = screen.getByText('Unrealized P&L').parentElement.textContent
  fireEvent.change(screen.getByLabelText(/entry price/i), { target: { value: '90000' } })
  const previewText = screen.getByText(/Preview \(unsaved\)/).parentElement.textContent
  expect(previewText).toContain('+$220.00')

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  })

  expect(api.calls).toHaveLength(1)
  expect(onPositionChange).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(/Preview \(unsaved\)/)).toBeNull()
  const updatedHeadline = screen.getByText('Unrealized P&L').parentElement.textContent
  expect(updatedHeadline).not.toBe(originalHeadline)
  expect(updatedHeadline).toContain('+$220.00')
})

it('requires DestructiveConfirmation before deleting the tracked position and locks dismissal while pending', async () => {
  const pendingDelete = Promise.withResolvers()
  const api = mockApi(['DELETE /api/updown/position'], () => pendingDelete.promise)
  const onPositionChange = vi.fn()
  render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh onPositionChange={onPositionChange} />)

  fireEvent.click(screen.getByRole('button', { name: 'Clear tracker' }))
  expect(api.calls).toHaveLength(0)

  let dialog = screen.getByRole('dialog', { name: 'Clear position tracker?' })
  expect(dialog.textContent).toContain('$100,000.00')
  expect(dialog.textContent).toContain('2 contracts')
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))

  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.calls).toHaveLength(0)

  fireEvent.click(screen.getByRole('button', { name: 'Clear tracker' }))
  dialog = screen.getByRole('dialog', { name: 'Clear position tracker?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Clear tracker' }))
  expect(api.calls).toHaveLength(1)
  expect(within(dialog).getByRole('button', { name: 'Clearing...' }).getAttribute('aria-disabled')).toBe('true')
  expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  const cancelEvent = new Event('cancel', { cancelable: true })
  dialog.dispatchEvent(cancelEvent)
  expect(cancelEvent.defaultPrevented).toBe(true)

  await act(async () => {
    pendingDelete.resolve(Response.json({ success: true }))
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(onPositionChange).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText(/entry price/i).value).toBe('')
})

it('keeps DestructiveConfirmation open with an inline alert when clearing fails', async () => {
  mockApi(['DELETE /api/updown/position'], async () => Response.json({ error: 'Disk busy' }, { status: 500 }))
  render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh />)

  fireEvent.click(screen.getByRole('button', { name: 'Clear tracker' }))
  const dialog = screen.getByRole('dialog', { name: 'Clear position tracker?' })
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear tracker' }))
  })
  expect(screen.getByRole('dialog', { name: 'Clear position tracker?' })).toBeTruthy()
  expect(within(dialog).getByRole('alert').textContent).toContain('Disk busy')
})

it('closes DestructiveConfirmation if an external update clears the saved position', () => {
  const { rerender } = render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh />)

  fireEvent.click(screen.getByRole('button', { name: 'Clear tracker' }))
  expect(screen.getByRole('dialog', { name: 'Clear position tracker?' })).toBeTruthy()

  rerender(<PositionTracker initialPosition={null} currentPrice={101000} priceFresh />)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('uses SaveBar for unsaved changes/discard and emits toast + sr-only status on save and clear', async () => {
  mockApi(['PUT /api/updown/position', 'DELETE /api/updown/position'], async () => Response.json({ success: true }))
  renderWithToasts(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh />)

  const entryInput = screen.getByLabelText(/entry price/i)
  fireEvent.change(entryInput, { target: { value: '95000' } })
  expect(screen.getByText('Unsaved changes')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  expect(entryInput.value).toBe('100000')
  expect(screen.queryByText('Unsaved changes')).toBeNull()

  fireEvent.change(entryInput, { target: { value: '95000' } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  })
  const savedMessages = screen.getAllByText('Position tracker saved.')
  expect(savedMessages.some(el => el.classList.contains('sr-only'))).toBe(true)
  expect(savedMessages.some(el => !el.classList.contains('sr-only'))).toBe(true)

  fireEvent.click(screen.getByRole('button', { name: 'Clear tracker' }))
  const dialog = screen.getByRole('dialog', { name: 'Clear position tracker?' })
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear tracker' }))
  })
  const clearedMessages = screen.getAllByText('Position tracker cleared.')
  expect(clearedMessages.some(el => el.classList.contains('sr-only'))).toBe(true)
  expect(clearedMessages.some(el => !el.classList.contains('sr-only'))).toBe(true)
})

it('preserves dirty local edits on remote position update and lets operator load server values or keep edits', () => {
  const { rerender } = render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh />)
  const entryInput = screen.getByLabelText(/entry price/i)
  const contractsInput = screen.getByLabelText(/contracts/i)

  // Operator edits entry price locally
  fireEvent.change(entryInput, { target: { value: '95000' } })
  expect(entryInput.value).toBe('95000')

  // Background poll delivers a changed server position
  const updatedServer = { entryPrice: 98000, contracts: 3, direction: 'up' }
  rerender(<PositionTracker initialPosition={updatedServer} currentPrice={101000} priceFresh />)

  // Local input is preserved, savedPosition P&L updates, and inline conflict banner is shown
  expect(entryInput.value).toBe('95000')
  expect(contractsInput.value).toBe('2')
  const banner = screen.getByRole('alert')
  expect(banner.textContent).toContain('$98,000.00')
  expect(banner.textContent).toContain('3 contracts')
  expect(screen.getByText('Unrealized P&L').parentElement.textContent).toContain('+$90.00')

  // Clicking "Keep my edits" dismisses the banner and preserves local inputs
  fireEvent.click(within(banner).getByRole('button', { name: 'Keep my edits' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(entryInput.value).toBe('95000')
  expect(contractsInput.value).toBe('2')

  // Another remote update re-shows the conflict banner; "Load server values" applies it and dismisses
  const thirdServer = { entryPrice: 99000, contracts: 4, direction: 'up' }
  rerender(<PositionTracker initialPosition={thirdServer} currentPrice={101000} priceFresh />)
  const secondBanner = screen.getByRole('alert')
  expect(entryInput.value).toBe('95000')
  fireEvent.click(within(secondBanner).getByRole('button', { name: 'Load server values' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(entryInput.value).toBe('99000')
  expect(contractsInput.value).toBe('4')
})

it('preserves dirty local edits and shows conflict banner if server clears position remotely', () => {
  const { rerender } = render(<PositionTracker initialPosition={saved} currentPrice={101000} priceFresh />)
  const entryInput = screen.getByLabelText(/entry price/i)
  const contractsInput = screen.getByLabelText(/contracts/i)

  fireEvent.change(contractsInput, { target: { value: '5' } })
  rerender(<PositionTracker initialPosition={null} currentPrice={101000} priceFresh />)

  expect(entryInput.value).toBe('100000')
  expect(contractsInput.value).toBe('5')
  const banner = screen.getByRole('alert')
  expect(banner.textContent).toContain('Position was cleared on the server')

  fireEvent.click(within(banner).getByRole('button', { name: 'Load server values' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(entryInput.value).toBe('')
  expect(contractsInput.value).toBe('')
})

