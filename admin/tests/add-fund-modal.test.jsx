import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import AddFundModal from '../src/components/AddFundModal'
import { mockApi } from './fixtures/vitestApi'



it('offers every supported exchange with human-readable labels and selects the first exchange on a fresh install', () => {
  render(<AddFundModal open exchanges={[]} />)

  const options = screen.getAllByRole('option')
  expect(options.map(option => option.value)).toEqual(['coinbase', 'gemini', 'cryptocom'])
  expect(options.map(option => option.textContent)).toEqual(['Coinbase', 'Gemini', 'Crypto.com'])
  expect(screen.getByLabelText('Exchange').value).toBe('coinbase')
  expect(screen.getByLabelText('Pair').value).toBe('BTC-USDC')
  const capitalHint = screen.getByText(/Seeds deposited capital and max deployed for this fund/)
  expect(capitalHint.querySelector('.font-mono')).toBeNull()
})

it.each([
  ['coinbase', ['coinbase', 'gemini', 'cryptocom'], 'BTC-USDC'],
  ['cryptocom', ['cryptocom', 'coinbase', 'gemini'], 'BTC_USD'],
])('lists configured %s first and can create a fund on an unconfigured exchange', async (configured, order, defaultPair) => {
  const fetchMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi(['POST /api/coinbase/funds', 'POST /api/cryptocom/funds'], fetchMock)
  const onCreated = vi.fn()
  render(<AddFundModal open exchanges={[{ name: configured }]} onCreated={onCreated} />)

  const exchange = screen.getByLabelText('Exchange')
  const pair = screen.getByLabelText('Pair')
  expect(screen.getAllByRole('option').map(option => option.value)).toEqual(order)
  expect(exchange.value).toBe(configured)
  expect(pair.value).toBe(defaultPair)

  fireEvent.change(exchange, { target: { value: 'gemini' } })
  expect(exchange.value).toBe('gemini')
  expect(pair.value).toBe('BTCUSD')

  const otherExchange = configured === 'coinbase' ? 'cryptocom' : 'coinbase'
  const otherPair = configured === 'coinbase' ? 'BTC_USD' : 'BTC-USDC'
  fireEvent.change(exchange, { target: { value: otherExchange } })
  expect(exchange.value).toBe(otherExchange)
  expect(pair.value).toBe(otherPair)

  fireEvent.click(screen.getByRole('button', { name: 'Create Fund' }))
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: otherExchange, pair: otherPair }))
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/${otherExchange}/funds`, expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: otherPair, productId: otherPair, totalAllocation: 5000, dryRun: true }),
  }))
})

it('submits once and keeps the form busy until the created-fund refresh finishes', async () => {
  const fetchMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi(['POST /api/coinbase/funds'], fetchMock)
  const refresh = Promise.withResolvers()
  const onCreated = vi.fn(() => refresh.promise)
  function Modal() {
    const [open, setOpen] = useState(true)
    return <AddFundModal open={open} onCreated={onCreated} onClose={() => setOpen(false)} />
  }
  render(<Modal />)

  const form = screen.getByRole('button', { name: 'Create Fund' }).closest('form')
  act(() => {
    fireEvent.submit(form)
    fireEvent.submit(form)
  })
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/coinbase/funds', expect.objectContaining({ method: 'POST' }))
  await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith({ exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(screen.getByLabelText('Pair').disabled).toBe(true)
  fireEvent.submit(form)
  expect(fetchMock).toHaveBeenCalledTimes(1)

  await act(async () => refresh.resolve())
  expect(screen.queryByRole('dialog')).toBeNull()
})
