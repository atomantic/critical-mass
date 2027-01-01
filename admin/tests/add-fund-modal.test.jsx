import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import AddFundModal from '../src/components/AddFundModal'
import { BrowserRouter } from '../src/lib/router'
import { clearAddFundDraft, loadAddFundDraft } from '../src/utils/addFundDraft.mjs'
import { mockApi } from './fixtures/vitestApi'

afterEach(() => {
  clearAddFundDraft()
  window.history.replaceState({}, '', '/')
})

const TEST_PRESETS = {
  conservative: { kFactor: 0.8, minIntervalMs: 180000 },
  moderate: { kFactor: 0.65, minIntervalMs: 120000 },
  aggressive: { kFactor: 0.5, minIntervalMs: 90000 },
  maximum: { kFactor: 0.3, minIntervalMs: 60000 },
}
const DEFAULT_MODERATE_REGIME = { aggressiveness: 'moderate', ...TEST_PRESETS.moderate }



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
    return Response.json({ presets: TEST_PRESETS })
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

  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(submitButton.disabled).toBe(false))
  fireEvent.click(submitButton)
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: otherExchange, pair: otherPair }))
  expect(postMock).toHaveBeenCalledExactlyOnceWith(`/api/${otherExchange}/funds`, expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: otherPair, productId: otherPair, totalAllocation: 5000, dryRun: true, regime: DEFAULT_MODERATE_REGIME }),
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
    return Response.json({ presets: TEST_PRESETS })
  })
  const refresh = Promise.withResolvers()
  const onCreated = vi.fn(() => refresh.promise)
  function Modal() {
    const [open, setOpen] = useState(true)
    return <AddFundModal open={open} onCreated={onCreated} onClose={() => setOpen(false)} />
  }
  render(<Modal />)

  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(submitButton.disabled).toBe(false))
  const form = submitButton.form
  expect(form).toBeTruthy()
  expect(submitButton.getAttribute('form')).toBe('add-fund-form')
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
    return Response.json({ presets: TEST_PRESETS })
  })
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} />)

  const pairInput = screen.getByLabelText('Pair')
  const capitalInput = screen.getByLabelText('Initial Capital (quote currency)')
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(submitButton.disabled).toBe(false))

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
    body: JSON.stringify({ pair: 'ETH-BTC', productId: 'ETH-BTC', totalAllocation: 0.5, dryRun: true, regime: DEFAULT_MODERATE_REGIME }),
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

it('does not say keys are missing when the key check itself fails', async () => {
  mockApi({
    'GET /api/coinbase/keys': () => Response.json({ error: 'Keys store offline' }, { status: 500 }),
    'GET /api/presets/aggressiveness': { presets: TEST_PRESETS },
  })
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onClose={vi.fn()} onCreated={vi.fn()} />)

  expect(await screen.findByText('Unavailable')).toBeTruthy()
  fireEvent.click(screen.getByLabelText(/Start in dry-run mode/))
  expect(screen.queryByText(/requires configured Coinbase API keys/)).toBeNull()
  expect(screen.queryByRole('link', { name: 'Configure Coinbase keys' })).toBeNull()
})

it('restores focus to the active input when a delayed API error clears submitting state', async () => {
  mockApi({
    'GET /api/coinbase/keys': { configured: true },
    'GET /api/presets/aggressiveness': { presets: TEST_PRESETS },
    'POST /api/coinbase/funds': () => new Promise(resolve => {
      setTimeout(() => resolve(Response.json({ error: 'Fund already exists' }, { status: 409 })), 40)
    }),
  })
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onClose={vi.fn()} onCreated={vi.fn()} />)
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(submitButton.disabled).toBe(false))
  const pairInput = screen.getByLabelText('Pair')
  pairInput.focus()
  fireEvent.click(submitButton)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Fund already exists')
  await waitFor(() => { expect(document.activeElement).toBe(pairInput) })
})

it('shows exchange key readiness, warns in dry-run and live mode without keys, and submits the chosen aggressiveness preset in regime', async () => {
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

  // Coinbase starts unconfigured with one contextual status callout and one Configure keys link
  expect(await screen.findByText('Not configured')).toBeTruthy()
  const configureLinks = screen.getAllByRole('link', { name: /Configure.*keys/i })
  expect(configureLinks).toHaveLength(1)
  expect(configureLinks[0].textContent).toBe('Configure keys')
  expect(configureLinks[0].getAttribute('href')).toBe('/keys/coinbase')

  // The missing-keys explanation shows in dry-run mode (checked by default), since the engine refuses to start either mode without keys
  const missingKeysCopy = 'Starting a Coinbase fund requires configured Coinbase API keys, including in dry-run mode.'
  expect(screen.getByText(missingKeysCopy)).toBeTruthy()

  // Unchecking dry-run keeps the same explanation in live mode
  const dryRunCheckbox = screen.getByLabelText(/Start in dry-run mode/)
  fireEvent.click(dryRunCheckbox)
  expect(dryRunCheckbox.checked).toBe(false)
  expect(screen.getByText(missingKeysCopy)).toBeTruthy()

  // Switching to Gemini updates key readiness to Configured and clears the missing-keys explanation
  fireEvent.change(screen.getByLabelText('Exchange'), { target: { value: 'gemini' } })
  expect(await screen.findByText('Configured')).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Manage keys' }).getAttribute('href')).toBe('/keys/gemini')
  expect(screen.queryByText(/requires configured .* API keys/)).toBeNull()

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

it('blocks fund creation while aggressiveness presets are pending and submits once resolved', async () => {
  const pendingPresets = Promise.withResolvers()
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: true })
    return pendingPresets.promise
  })
  const onCreated = vi.fn()
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onCreated={onCreated} />)

  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  expect(submitButton.disabled).toBe(true)
  expect(screen.getByText(/Loading global preset parameters/)).toBeTruthy()

  // Even a direct form submit must not fall back to server defaults while presets are pending.
  fireEvent.submit(submitButton.form)
  expect(postMock).not.toHaveBeenCalled()

  await act(async () => {
    pendingPresets.resolve(Response.json({ presets: TEST_PRESETS }))
  })
  await waitFor(() => expect(submitButton.disabled).toBe(false))

  fireEvent.click(submitButton)
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(postMock).toHaveBeenCalledExactlyOnceWith('/api/coinbase/funds', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: 'BTC-USDC', productId: 'BTC-USDC', totalAllocation: 5000, dryRun: true, regime: DEFAULT_MODERATE_REGIME }),
  }))
})

it('exposes retry on preset fetch failure and blocks Create until retry succeeds', async () => {
  let presetAttempts = 0
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: true })
    presetAttempts += 1
    if (presetAttempts === 1) return Response.json({ error: 'Preset store offline' }, { status: 500 })
    return Response.json({ presets: TEST_PRESETS })
  })
  const onCreated = vi.fn()
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onCreated={onCreated} />)

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Preset store offline')
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  expect(submitButton.disabled).toBe(true)

  fireEvent.submit(submitButton.form)
  expect(postMock).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(submitButton.disabled).toBe(false))
  expect(presetAttempts).toBe(2)

  fireEvent.click(submitButton)
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(postMock).toHaveBeenCalledExactlyOnceWith('/api/coinbase/funds', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ pair: 'BTC-USDC', productId: 'BTC-USDC', totalAllocation: 5000, dryRun: true, regime: DEFAULT_MODERATE_REGIME }),
  }))
})

it('blocks Create when the selected aggressiveness preset is missing from the server response', async () => {
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: true })
    return Response.json({ presets: { conservative: TEST_PRESETS.conservative } })
  })
  const onCreated = vi.fn()
  render(<AddFundModal open exchanges={[{ name: 'coinbase' }]} onCreated={onCreated} />)

  // Default Moderate preset is missing -> Create Fund stays blocked with warning and Retry button.
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Selected preset "Moderate" is unavailable')
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  expect(submitButton.disabled).toBe(true)
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()

  fireEvent.submit(submitButton.form)
  expect(postMock).not.toHaveBeenCalled()

  // Selecting an available preset (Conservative) enables creation and submits its parameters.
  fireEvent.click(screen.getByRole('button', { name: 'Conservative' }))
  expect(submitButton.disabled).toBe(false)
  fireEvent.click(submitButton)
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(postMock).toHaveBeenCalledExactlyOnceWith('/api/coinbase/funds', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({
      pair: 'BTC-USDC',
      productId: 'BTC-USDC',
      totalAllocation: 5000,
      dryRun: true,
      regime: { aggressiveness: 'conservative', ...TEST_PRESETS.conservative },
    }),
  }))
})

it('saves edited draft fields to sessionStorage and navigates directly to Exchange Keys without a discard prompt', async () => {
  mockApi({
    'GET /api/coinbase/keys': { configured: false },
    'GET /api/presets/aggressiveness': { presets: TEST_PRESETS },
  })
  window.history.replaceState({}, '', '/coinbase/BTC-USDC')
  const onClose = vi.fn()
  function Modal() {
    const [open, setOpen] = useState(true)
    return (
      <BrowserRouter>
        <AddFundModal open={open} exchanges={[{ name: 'coinbase' }]} onClose={() => { onClose(); setOpen(false) }} />
      </BrowserRouter>
    )
  }
  render(<Modal />)

  await screen.findByText('Not configured')
  fireEvent.change(screen.getByLabelText('Pair'), { target: { value: 'ETH-USDC' } })
  fireEvent.change(screen.getByLabelText('Initial Capital (quote currency)'), { target: { value: '2500' } })
  fireEvent.click(screen.getByRole('button', { name: 'Aggressive' }))
  fireEvent.click(screen.getByLabelText(/Start in dry-run mode/))

  // Clicking Configure keys in the consolidated status callout saves the draft and navigates directly.
  const configureExchangeLink = screen.getByRole('link', { name: 'Configure keys' })
  expect(configureExchangeLink.getAttribute('href')).toBe('/keys/coinbase?returnTo=%2Fcoinbase%2FBTC-USDC&resume=add-fund')
  fireEvent.click(configureExchangeLink)

  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(window.location.pathname).toBe('/keys/coinbase')
  expect(window.location.search).toBe('?returnTo=%2Fcoinbase%2FBTC-USDC&resume=add-fund')
  expect(loadAddFundDraft()).toEqual({
    exchange: 'coinbase',
    pair: 'ETH-USDC',
    totalAllocation: '2500',
    dryRun: false,
    preset: 'aggressive',
    returnTo: '/coinbase/BTC-USDC',
  })
})

it('restores saved draft fields when initialDraft is provided and clears draft on cancel or successful creation', async () => {
  const postMock = vi.fn(async () => Response.json({ success: true }, { status: 201 }))
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/gemini/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postMock(url, options)
    if (url.endsWith('/keys')) return Response.json({ configured: true })
    return Response.json({ presets: TEST_PRESETS })
  })
  const initialDraft = {
    exchange: 'gemini',
    pair: 'ETHUSD',
    totalAllocation: '3200',
    dryRun: false,
    preset: 'aggressive',
    returnTo: '/',
  }
  sessionStorage.setItem('critical-mass:add-fund-draft', JSON.stringify(initialDraft))

  const onClose = vi.fn()
  const { unmount } = render(
    <BrowserRouter>
      <AddFundModal open initialDraft={initialDraft} exchanges={[{ name: 'coinbase' }]} onClose={onClose} />
    </BrowserRouter>,
  )

  expect(screen.getByLabelText('Exchange').value).toBe('gemini')
  expect(screen.getByLabelText('Pair').value).toBe('ETHUSD')
  expect(screen.getByLabelText('Initial Capital (quote currency)').value).toBe('3200')
  expect(screen.getByLabelText(/Start in dry-run mode/).checked).toBe(false)
  expect(screen.getByRole('button', { name: 'Aggressive' }).getAttribute('aria-pressed')).toBe('true')
  expect(await screen.findByText('Configured')).toBeTruthy()

  // Explicit Cancel clears the saved draft.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(loadAddFundDraft()).toBeNull()
  unmount()

  // Successful fund creation also clears the saved draft.
  const createdDraft = {
    exchange: 'gemini',
    pair: 'SOLUSD',
    totalAllocation: '1500',
    dryRun: true,
    preset: 'conservative',
    returnTo: '/',
  }
  sessionStorage.setItem('critical-mass:add-fund-draft', JSON.stringify(createdDraft))
  const onCreated = vi.fn()
  render(
    <BrowserRouter>
      <AddFundModal open initialDraft={createdDraft} exchanges={[{ name: 'coinbase' }]} onCreated={onCreated} onClose={vi.fn()} />
    </BrowserRouter>,
  )
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(submitButton.disabled).toBe(false))
  fireEvent.click(submitButton)
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: 'gemini', pair: 'SOLUSD' }))
  expect(loadAddFundDraft()).toBeNull()
})

it('blocks Configure keys navigation synchronously and while fund creation POST is in flight', async () => {
  const postDeferred = Promise.withResolvers()
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/funds',
  ], async (url, options) => {
    if (options?.method === 'POST') return postDeferred.promise
    if (url.endsWith('/keys')) return Response.json({ configured: false })
    return Response.json({ presets: TEST_PRESETS })
  })
  window.history.replaceState({}, '', '/')
  const onClose = vi.fn()
  const onCreated = vi.fn()
  function Modal() {
    const [open, setOpen] = useState(true)
    return (
      <BrowserRouter>
        <AddFundModal open={open} exchanges={[{ name: 'coinbase' }]} onCreated={onCreated} onClose={() => { onClose(); setOpen(false) }} />
      </BrowserRouter>
    )
  }
  render(<Modal />)

  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(submitButton.disabled).toBe(false))
  const form = submitButton.form
  const keysLink = screen.getByRole('link', { name: 'Configure keys' })

  // Same-tick synchronous submit + Configure keys click must be blocked by submittingRef.
  act(() => {
    fireEvent.submit(form)
    fireEvent.click(keysLink)
  })
  expect(onClose).not.toHaveBeenCalled()
  expect(window.location.pathname).toBe('/')
  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()

  // While POST remains pending after re-render, Configure keys stays aria-disabled and blocked.
  await waitFor(() => expect(keysLink.getAttribute('aria-disabled')).toBe('true'))
  fireEvent.click(keysLink)
  expect(onClose).not.toHaveBeenCalled()
  expect(window.location.pathname).toBe('/')

  await act(async () => {
    postDeferred.resolve(Response.json({ success: true }, { status: 201 }))
  })
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(window.location.pathname).toBe('/')
})

it('retains AddFundModal on sessionStorage failure when dirty and offers explicit recovery or discard', async () => {
  mockApi({
    'GET /api/coinbase/keys': { configured: false },
    'GET /api/presets/aggressiveness': { presets: TEST_PRESETS },
  })
  window.history.replaceState({}, '', '/coinbase/BTC-USDC')
  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('QuotaExceededError', 'QuotaExceededError')
  })

  const onClose = vi.fn()
  function Modal() {
    const [open, setOpen] = useState(true)
    return (
      <BrowserRouter>
        <AddFundModal open={open} exchanges={[{ name: 'coinbase' }]} onClose={() => { onClose(); setOpen(false) }} />
      </BrowserRouter>
    )
  }

  try {
    render(<Modal />)
    await screen.findByText('Not configured')
    fireEvent.change(screen.getByLabelText('Pair'), { target: { value: 'SOL-USDC' } })
    fireEvent.change(screen.getByLabelText('Initial Capital (quote currency)'), { target: { value: '3300' } })

    fireEvent.click(screen.getByRole('link', { name: 'Configure keys' }))

    // Modal stays open, does not navigate, and presents explicit recovery dialog
    expect(onClose).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/coinbase/BTC-USDC')
    const failureDialog = screen.getByRole('dialog', { name: 'Could Not Save Fund Draft' })
    expect(failureDialog.textContent).toContain('session storage is unavailable or full')
    const newTabLink = screen.getByRole('link', { name: 'Open Keys in New Tab' })
    expect(newTabLink.getAttribute('href')).toBe('/keys/coinbase')
    expect(newTabLink.getAttribute('target')).toBe('_blank')

    // Keep Editing retains entered values
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
    expect(screen.queryByRole('dialog', { name: 'Could Not Save Fund Draft' })).toBeNull()
    expect(screen.getByLabelText('Pair').value).toBe('SOL-USDC')
    expect(screen.getByLabelText('Initial Capital (quote currency)').value).toBe('3300')

    // Explicit Discard & Continue closes modal and navigates to plain /keys/coinbase (no resume param)
    fireEvent.click(screen.getByRole('link', { name: 'Configure keys' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard & Continue' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(window.location.pathname).toBe('/keys/coinbase')
    expect(window.location.search).toBe('')
  } finally {
    setItemSpy.mockRestore()
  }
})

it('pins #addFundDryRun in the sticky footer outside the scrolling form and places Pair and Initial Capital in a responsive 2-column grid', () => {
  render(<AddFundModal open exchanges={[]} />)

  const form = document.getElementById('add-fund-form')
  const dryRunCheckbox = document.getElementById('addFundDryRun')
  const submitButton = screen.getByRole('button', { name: 'Create Fund' })
  const cancelButton = screen.getByRole('button', { name: 'Cancel' })

  expect(form.contains(dryRunCheckbox)).toBe(false)
  expect(dryRunCheckbox.getAttribute('form')).toBe('add-fund-form')
  expect(dryRunCheckbox.checked).toBe(true)

  const dialog = screen.getByRole('dialog', { name: 'Add Fund' })
  const footerSlot = dialog.firstElementChild.children[2]
  expect(footerSlot.contains(dryRunCheckbox)).toBe(true)
  expect(footerSlot.contains(cancelButton)).toBe(true)
  expect(footerSlot.contains(submitButton)).toBe(true)

  const pairInput = screen.getByLabelText('Pair')
  const capitalInput = screen.getByLabelText('Initial Capital (quote currency)')
  const pairCapitalRow = pairInput.closest('.sm\\:grid-cols-2')
  expect(pairCapitalRow).toBeTruthy()
  expect(pairCapitalRow.contains(capitalInput)).toBe(true)
})

it('leaves Pair empty when the exchange default pair already exists, preserves clean isDirty and draft restore, and updates cleanly on exchange switch', () => {
  const existingFunds = [
    { name: 'coinbase', pair: 'BTC-USDC' },
    { name: 'cryptocom', productId: 'BTC_USD' },
  ]
  const onClose = vi.fn()
  const { unmount } = render(
    <AddFundModal open exchanges={existingFunds} onClose={onClose} />,
  )

  const exchange = screen.getByLabelText('Exchange')
  const pair = screen.getByLabelText('Pair')
  expect(exchange.value).toBe('coinbase')
  expect(pair.value).toBe('')
  expect(pair.getAttribute('placeholder')).toBe('BTC-USDC')

  // Unmodified empty pair is not dirty: backdrop click closes without a discard prompt.
  fireEvent.click(screen.getByRole('dialog', { name: 'Add Fund' }))
  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
  expect(onClose).toHaveBeenCalledTimes(1)
  unmount()

  // Switching exchanges fills defaultPair only when that exchange does not already have it.
  const { unmount: unmountSwitch } = render(<AddFundModal open exchanges={existingFunds} onClose={vi.fn()} />)
  const exchangeSelect = screen.getByLabelText('Exchange')
  const pairInput = screen.getByLabelText('Pair')
  expect(pairInput.value).toBe('')

  fireEvent.change(exchangeSelect, { target: { value: 'gemini' } })
  expect(pairInput.value).toBe('BTCUSD')

  fireEvent.change(exchangeSelect, { target: { value: 'cryptocom' } })
  expect(pairInput.value).toBe('')

  // Custom pair input still reformats when switching exchanges.
  fireEvent.change(pairInput, { target: { value: 'ETH_USD' } })
  fireEvent.change(exchangeSelect, { target: { value: 'coinbase' } })
  expect(pairInput.value).toBe('ETH-USD')
  unmountSwitch()

  // Restoring an explicit draft pair works even when the exchange's default pair exists.
  render(
    <AddFundModal
      open
      exchanges={existingFunds}
      initialDraft={{ exchange: 'coinbase', pair: 'SOL-USDC', totalAllocation: '2500', dryRun: false, preset: 'aggressive' }}
      onClose={vi.fn()}
    />,
  )
  expect(screen.getByLabelText('Pair').value).toBe('SOL-USDC')
})
