import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import TradeHistory from '../src/components/updown/TradeHistory'
import { mockApi } from './fixtures/vitestApi'

const ok = data => Response.json(data)
const trade = { id: 7, date: '2026-09-09', cost: 500, returnAmount: 650, note: 'test', direction: 'up' }
const listReply = () => ok({ success: true, items: [trade], total: 1, summary: null })
const editButton = () => screen.findByRole('button', { name: /Edit trade from/ })
const statusText = container => container.querySelector('[role="status"]').textContent

it('moves focus to the form heading when Edit opens the form, with Date next in order', async () => {
  mockApi(['GET /api/updown/trades'], listReply)
  render(<TradeHistory />)
  fireEvent.click(await editButton())

  const heading = screen.getByRole('heading', { name: /Edit trade from/ })
  await waitFor(() => expect(document.activeElement).toBe(heading))
  // The first tab stop in the form (tabIndex >= 0, enabled) is Date, the next control after the heading.
  const form = screen.getByRole('form', { name: /Edit trade from/ })
  const tabStops = [...form.querySelectorAll('input, select, textarea, button')]
    .filter(el => el.tabIndex >= 0 && !el.disabled)
  expect(tabStops[0]).toBe(screen.getByLabelText('Date'))
})

it('Cancel returns focus to the Edit button of the row that opened the form', async () => {
  mockApi(['GET /api/updown/trades'], listReply)
  render(<TradeHistory />)
  const edit = await editButton()
  fireEvent.click(edit)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

  await waitFor(() => expect(document.activeElement).toBe(edit))
  expect(screen.queryByRole('heading', { name: /Edit trade from/ })).toBeNull()
})

it('a successful update returns focus to the same row and announces the change', async () => {
  mockApi(['GET /api/updown/trades', 'PUT /api/updown/trades/7'], async (_url, options = {}) => options.method === 'PUT'
    ? ok({ success: true })
    : listReply())
  const { container } = render(<TradeHistory />)
  const edit = await editButton()
  fireEvent.click(edit)
  fireEvent.click(screen.getByRole('button', { name: 'Update' }))

  await waitFor(() => expect(statusText(container)).toBe('Trade updated'))
  await waitFor(() => expect(document.activeElement).toBe(edit))
})

it('a successful save of a new trade focuses Add Trade and announces it', async () => {
  mockApi(['GET /api/updown/trades', 'POST /api/updown/trades'], async (_url, options = {}) => options.method === 'POST'
    ? ok({ success: true })
    : listReply())
  const { container } = render(<TradeHistory />)
  const addTrade = screen.getByRole('button', { name: 'Add Trade' })
  fireEvent.click(addTrade)
  fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '20' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))

  await waitFor(() => expect(statusText(container)).toBe('Trade saved'))
  await waitFor(() => expect(document.activeElement).toBe(addTrade))
})

it('a failed update leaves the status region empty', async () => {
  mockApi(['GET /api/updown/trades', 'PUT /api/updown/trades/7'], async (_url, options = {}) => options.method === 'PUT'
    ? Response.json({ error: 'Trade not found' }, { status: 404 })
    : listReply())
  const { container } = render(<TradeHistory />)
  fireEvent.click(await editButton())
  fireEvent.click(screen.getByRole('button', { name: 'Update' }))

  await screen.findByText('Update trade failed')
  expect(statusText(container)).toBe('')
})

it('a successful save announces again when the previous save announced the same text', async () => {
  mockApi(['GET /api/updown/trades', 'POST /api/updown/trades'], async (_url, options = {}) => options.method === 'POST'
    ? ok({ success: true })
    : listReply())
  const { container } = render(<TradeHistory />)
  for (const value of ['10', '30']) {
    fireEvent.click(screen.getByRole('button', { name: 'Add Trade' }))
    fireEvent.change(screen.getByLabelText('Cost (Open)'), { target: { value } })
    fireEvent.change(screen.getByLabelText('Return (Close)'), { target: { value: '20' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    // The status clears as the new save starts, so the second "Trade saved" is a fresh change.
    expect(statusText(container)).toBe('')
    await waitFor(() => expect(statusText(container)).toBe('Trade saved'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add Trade' }).disabled).toBe(false))
  }
})

it('a confirmed delete focuses Add Trade, not the removed row, and announces the deletion', async () => {
  let deleted = false
  mockApi(['GET /api/updown/trades', 'DELETE /api/updown/trades/7'], async (_url, options = {}) => {
    if (options.method === 'DELETE') {
      deleted = true
      return ok({ success: true })
    }
    return deleted ? ok({ success: true, items: [], total: 0, summary: null }) : listReply()
  })
  const { container } = render(<TradeHistory />)
  fireEvent.click(await screen.findByRole('button', { name: /Delete trade from/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Delete trade?' }))
  fireEvent.click(dialog.getByRole('button', { name: 'Delete trade' }))

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(screen.queryByRole('button', { name: /Edit trade from/ })).toBeNull())
  await waitFor(() => expect(statusText(container)).toBe('Trade deleted'))
  const addTrade = screen.getByRole('button', { name: 'Add Trade' })
  await waitFor(() => expect(document.activeElement).toBe(addTrade))
})

it('Add Trade reports the open form through aria-expanded', async () => {
  mockApi(['GET /api/updown/trades'], listReply)
  render(<TradeHistory />)
  const addTrade = screen.getByRole('button', { name: 'Add Trade' })
  expect(addTrade.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(addTrade)
  expect(addTrade.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(addTrade)
  expect(addTrade.getAttribute('aria-expanded')).toBe('false')
})
