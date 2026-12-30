import React from 'react'
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import TradeHistory from '../src/components/updown/TradeHistory'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'



const tradesPath = '/api/updown/trades'
const trade = { id: 7, date: '2026-09-09', cost: 500, returnAmount: 650, note: 'test note', direction: 'up' }
const input = { date: trade.date, cost: '200+300', returnAmount: '650', note: 'attempted edit', direction: 'up' }
const editorName = method => method === 'PUT' ? /Edit trade from/ : 'New trade'
const button = name => screen.getByRole('button', { name })
const field = label => screen.getByLabelText(label, { exact: false })

async function setup(method, reply) {
  const path = method === 'POST' ? tradesPath : `${tradesPath}/${trade.id}`
  const api = mockApi({
    [`GET ${tradesPath}?order=desc&limit=50&offset=0`]: { success: true, items: [trade], total: 1, summary: null },
    ...reply && { [`${method} ${path}`]: reply },
  })
  render(<TradeHistory />)
  const edit = await screen.findByRole('button', { name: /Edit trade from/ })
  fireEvent.click(method === 'PUT' ? edit : button('Add Trade'))
  fireEvent.change(field('Date'), { target: { value: input.date } })
  fireEvent.change(field('Cost (Open)'), { target: { value: input.cost } })
  fireEvent.change(field('Return (Close)'), { target: { value: input.returnAmount } })
  fireEvent.change(field('Note (optional)'), { target: { value: input.note } })
  fireEvent.click(within(screen.getByRole('group', { name: 'Direction' })).getByRole('button', { name: 'Up' }))
  if (method === 'DELETE') {
    fireEvent.click(button(/Delete trade from/))
    const dialog = within(screen.getByRole('dialog', { name: 'Delete trade?' }))
    return { ...api, path, submit: dialog.getByRole('button', { name: 'Delete trade' }) }
  }
  return { ...api, path, submit: button(method === 'PUT' ? 'Update' : 'Save') }
}

function expectInput(method) {
  expect(screen.getByRole('heading', { name: editorName(method) })).toBeTruthy()
  expect(field('Date').value).toBe(input.date)
  expect(field('Cost (Open)').value).toBe(input.cost)
  expect(field('Return (Close)').value).toBe(input.returnAmount)
  expect(field('Note (optional)').value).toBe(input.note)
  expect(within(screen.getByRole('group', { name: 'Direction' })).getByRole('button', { name: 'Up' }).getAttribute('aria-pressed')).toBe('true')
}

async function expectRetained({ calls, path, submit }, method, title, message) {
  const notice = await screen.findByText(title)
  const toast = within(notice.closest('[role="alert"]'))
  expect(toast.getByText(message)).toBeTruthy()
  expectInput(method)
  expect(submit.disabled).toBe(false)
  expect(button('Add Trade').disabled).toBe(false)
  expect(screen.getAllByRole('button', { name: /Edit trade from/ })).toHaveLength(1)
  expect(calls.map(call => [call.method, new URL(call.url).pathname])).toEqual([['GET', tradesPath], [method, path]])
}

describe('Trade History mutation integration (#336)', () => {
  for (const [method, status, error, title, expectedMessage] of [
    ['POST', 500, 'Save rejected', 'Save trade failed', 'Save rejected. The request may have been applied; refresh status before retrying.'],
    ['PUT', 404, 'Trade not found', 'Update trade failed', 'Trade not found'],
    ['DELETE', 500, 'Delete rejected', 'Delete trade failed', 'Delete rejected. The request may have been applied; refresh status before retrying.'],
  ]) {
    it(`${method} HTTP ${status} failure preserves the editor and rows with feedback`, async () => {
      const view = await setup(method, () => Response.json({ error }, { status }))
      fireEvent.click(view.submit)
      await expectRetained(view, method, title, expectedMessage)
    })

    it(`${method} network rejection releases busy state and retains input`, async () => {
      const view = await setup(method, () => { throw new Error('Disconnected') })
      fireEvent.click(view.submit)
      await expectRetained(view, method, title, /^Disconnected\. The request may have reached the server/)
    })

    it(`${method} success refreshes once and releases pending controls`, async () => {
      const { promise, resolve } = Promise.withResolvers()
      const { calls, path, submit } = await setup(method, () => promise)
      fireEvent.click(submit)
      // The delete dialog's Confirm stays focusable (aria-disabled); form buttons are disabled.
      expect(submit.disabled || submit.getAttribute('aria-disabled') === 'true').toBe(true)
      expect(button('Add Trade').disabled).toBe(true)
      expect(button(/Edit trade from/).disabled).toBe(true)
      expect(button(/Delete trade from/).disabled).toBe(true)
      fireEvent.click(submit)
      fireEvent.click(button(/Edit trade from/))
      fireEvent.click(button(/Delete trade from/))
      expectInput(method)
      expect(calls).toHaveLength(2)
      await act(async () => { resolve({}) })
      expect(button('Add Trade').disabled).toBe(false)
      expect(calls.map(call => [call.method, new URL(call.url).pathname])).toEqual([
        ['GET', tradesPath], [method, path], ['GET', tradesPath],
      ])
      expect(screen.queryByRole('alert')).toBeNull()
      if (method === 'DELETE') {
        expect(screen.queryByRole('dialog')).toBeNull()
        expectInput(method)
      } else {
        expect(screen.queryByRole('heading', { name: editorName(method) })).toBeNull()
        expect(await calls[1].json()).toEqual({ ...input, cost: 500, returnAmount: 650, ...(method === 'PUT' && { boughtAt: null }) })
        fireEvent.click(button('Add Trade'))
        expect(field('Cost (Open)').value).toBe('')
      }
    })
  }

  it.each(['PUT', 'POST'])('%s sends an explicit null for Auto and an empty buy time only on an edit (#3175)', async (method) => {
    const { calls, submit } = await setup(method, {})
    fireEvent.click(within(screen.getByRole('group', { name: 'Direction' })).getByRole('button', { name: 'Auto' }))
    await act(async () => { fireEvent.click(submit) })
    const body = await calls[1].json()
    if (method === 'PUT') expect(body).toMatchObject({ direction: null, boughtAt: null })
    else for (const key of ['direction', 'boughtAt']) expect(body).not.toHaveProperty(key)
  })

  it('keeps invalid amounts local without starting a mutation', async () => {
    const { calls, submit } = await setup('POST')
    fireEvent.change(field('Cost (Open)'), { target: { value: '12abc' } })
    fireEvent.click(submit)
    await waitFor(() => expect(field('Cost (Open)').getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByRole('alert').textContent).toMatch(/Enter a finite number or sum/)
    expect(screen.getByRole('heading', { name: 'New trade' })).toBeTruthy()
    expect(submit.disabled).toBe(false)
    expect(calls.map(call => call.method)).toEqual(['GET'])
  })
})
