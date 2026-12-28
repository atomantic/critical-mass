import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import AddFundModal from '../src/components/AddFundModal'
import { mockApi } from './fixtures/vitestApi'



it('focuses and selects the Pair input when the dialog opens', () => {
  const { rerender } = render(<AddFundModal open={false} exchanges={[]} />)
  rerender(<AddFundModal open exchanges={[]} />)

  const pair = screen.getByLabelText('Pair')
  expect(document.activeElement).toBe(pair)
  expect(pair.selectionStart).toBe(0)
  expect(pair.selectionEnd).toBe(pair.value.length)
})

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
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
    'POST /api/cryptocom/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: false })
    return Response.json({ presets: {} })
  })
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
  expect(postMock).toHaveBeenCalledExactlyOnceWith(`/api/${otherExchange}/funds`, expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: otherPair, productId: otherPair, totalAllocation: 5000, dryRun: true }),
  }))
})

it('submits once and keeps the form busy until the created-fund refresh finishes', async () => {
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: true })
    return Response.json({ presets: {} })
  })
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
  expect(postMock).toHaveBeenCalledExactlyOnceWith('/api/coinbase/funds', expect.objectContaining({ method: 'POST' }))
  await waitFor(() => expect(onCreated).toHaveBeenCalledExactlyOnceWith({ exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(screen.getByLabelText('Pair').readOnly).toBe(true)
  fireEvent.submit(form)
  expect(postMock).toHaveBeenCalledTimes(1)

  await act(async () => refresh.resolve())
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('enforces positive Initial Capital (> 0), accepts small positive values, and renders pair and capital errors inline', async () => {
  const postMock = vi.fn(async () => Response.json({ success: false, error: 'Duplicate fund' }, { status: 409 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: true })
    return Response.json({ presets: {} })
  })
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} />)

  const pairInput = screen.getByLabelText('Pair')
  const capitalInput = screen.getByLabelText('Initial Capital (quote currency)')
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })

  expect(capitalInput.getAttribute('min')).toBe('0')
  expect(screen.queryByText(/Minimum 100/)).toBeNull()

  // Invalid pair and non-positive capital show inline errors and do not call API or show bottom StatusAlert.
  fireEvent.change(pairInput, { target: { value: '' } })
  fireEvent.change(capitalInput, { target: { value: '0' } })
  fireEvent.click(submitButton)

  expect(postMock).not.toHaveBeenCalled()
  expect(pairInput.getAttribute('aria-invalid')).toBe('true')
  expect(capitalInput.getAttribute('aria-invalid')).toBe('true')
  expect(screen.getByText('Pair is required.')).toBeTruthy()
  expect(screen.getByText('Enter a number greater than 0.')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()

  // Negative capital remains invalid.
  fireEvent.change(capitalInput, { target: { value: '-50' } })
  expect(capitalInput.getAttribute('aria-invalid')).toBe('true')

  // Small positive capital (e.g. BTC-quoted pairs like ETH-BTC with 0.5 BTC) clears inline errors and submits.
  fireEvent.change(pairInput, { target: { value: 'ETH-BTC' } })
  fireEvent.change(capitalInput, { target: { value: '0.5' } })
  expect(pairInput.getAttribute('aria-invalid')).toBeNull()
  expect(capitalInput.getAttribute('aria-invalid')).toBeNull()

  fireEvent.click(submitButton)
  expect((await screen.findByRole('alert')).textContent).toContain('Duplicate fund')
  expect(postMock).toHaveBeenCalledExactlyOnceWith('/api/coinbase/funds', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: 'ETH-BTC', productId: 'ETH-BTC', totalAllocation: 0.5, dryRun: true }),
  }))
})

it('closes immediately on Escape or backdrop click when unmodified, and prompts when dirty', () => {
  function Modal() {
    const [open, setOpen] = useState(true)
    return (
      <>
        <button onClick={() => setOpen(true)}>Reopen</button>
        <AddFundModal open={open} exchanges={[]} onClose={() => setOpen(false)} />
      </>
    )
  }
  render(<Modal />)

  // Unmodified: backdrop click closes immediately
  fireEvent.click(screen.getByRole('dialog', { name: 'Add Fund' }))
  expect(screen.queryByRole('dialog')).toBeNull()

  // Reopen and modify Pair
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }))
  const dialog = screen.getByRole('dialog', { name: 'Add Fund' })
  fireEvent.change(screen.getByLabelText('Pair'), { target: { value: 'ETH-USDC' } })

  // Escape prompts before closing
  const cancelEvent = new Event('cancel', { cancelable: true })
  act(() => { dialog.dispatchEvent(cancelEvent) })
  expect(cancelEvent.defaultPrevented).toBe(true)
  expect(screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()

  // Keep Editing keeps modal open with modified value
  fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
  expect(screen.getByLabelText('Pair').value).toBe('ETH-USDC')

  // Backdrop click also prompts, and Discard Changes closes
  fireEvent.click(dialog)
  expect(screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('restores focus to the active input when a delayed API error clears submitting state', async () => {
  mockApi({
    'GET /api/coinbase/keys': { configured: true },
    'GET /api/presets/aggressiveness': { presets: {} },
    'POST /api/coinbase/funds': () => new Promise(resolve => {
      setTimeout(() => resolve(Response.json({ error: 'Fund already exists' }, { status: 409 })), 40)
    }),
  })
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onClose={vi.fn()} onCreated={vi.fn()} />)
  const pairInput = screen.getByLabelText('Pair')
  pairInput.focus()
  fireEvent.click(screen.getByRole('button', { name: 'Create Fund' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Fund already exists')
  await waitFor(() => { expect(document.activeElement).toBe(pairInput) })
})

it('shows exchange key readiness, warns on live mode without keys, and submits the chosen aggressiveness preset in regime', async () => {
  const presets = {
    conservative: { kFactor: 0.8, minIntervalMs: 180000 },
    moderate: { kFactor: 0.65, minIntervalMs: 120000 },
    aggressive: { kFactor: 0.5, minIntervalMs: 90000 },
    maximum: { kFactor: 0.3, minIntervalMs: 60000 },
  }
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/gemini/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url === '/api/coinbase/keys') return Response.json({ configured: false })
    if (url === '/api/gemini/keys') return Response.json({ configured: true })
    return Response.json({ presets })
  })
  const onCreated = vi.fn()
  render(<AddFundModal open exchanges={[]} onCreated={onCreated} />)

  // Coinbase starts unconfigured with direct link to /keys/coinbase
  expect(await screen.findByText('Not configured')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Configure keys' }).getAttribute('href')).toBe('/keys/coinbase')

  // Unchecking dry-run shows a live-mode warning when keys are not configured
  const dryRunCheckbox = screen.getByLabelText(/Start in dry-run mode/)
  fireEvent.click(dryRunCheckbox)
  expect((await screen.findByRole('alert')).textContent).toContain('Live mode requires configured Coinbase API keys')

  // Switching to Gemini updates key readiness to Configured and clears the warning
  fireEvent.change(screen.getByLabelText('Exchange'), { target: { value: 'gemini' } })
  expect(await screen.findByText('Configured')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Manage keys' }).getAttribute('href')).toBe('/keys/gemini')
  expect(screen.queryByRole('alert')).toBeNull()

  // Selecting Aggressive preset sends its parameters in regime
  fireEvent.click(screen.getByRole('button', { name: 'Aggressive' }))
  fireEvent.click(screen.getByRole('button', { name: 'Create Fund' }))

  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: 'gemini', pair: 'BTCUSD' }))
  expect(postMock).toHaveBeenCalledExactlyOnceWith('/api/gemini/funds', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({
      pair: 'BTCUSD',
      productId: 'BTCUSD',
      totalAllocation: 5000,
      dryRun: false,
      regime: { aggressiveness: 'aggressive', kFactor: 0.5, minIntervalMs: 90000 },
    }),
  }))
})
