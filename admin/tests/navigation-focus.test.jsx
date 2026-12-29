import React, { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import ExchangeSelector from '../src/components/ExchangeSelector'
import ModalDialog from '../src/components/ui/ModalDialog'
import PageHeader from '../src/components/ui/PageHeader'
import { BrowserRouter } from '../src/lib/router'
import { useNavigate } from '../src/lib/routerContext'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// The Simple DCA banner has its own tests (legacy-dca-notice.test.jsx).
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => false }))
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
const lazyRoute = vi.hoisted(() => {
  let resolve
  const ready = new Promise(done => { resolve = done })
  return { ready, resolve }
})
vi.mock('../src/components/NotificationsConfig', async () => {
  await lazyRoute.ready
  return {
    default: () => (
      <>
        <PageHeader title="Telegram Notifications" />
        <button>Destination settings</button>
      </>
    ),
  }
})
vi.mock('../src/components/BackupRestore', () => ({
  default: () => <PageHeader title="Backups" />,
}))
vi.mock('../src/components/AggressivenessPresets', () => ({
  default: () => <PageHeader title="Aggressiveness Presets" />,
}))
vi.mock('../src/components/TransactionsRegime', () => ({
  default: () => <div>Transactions</div>,
}))
const exchanges = [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }]
const response = data => Response.json(data)

let replyToApi
beforeEach(() => {
  window.history.replaceState({}, '', '/coinbase/BTC-USDC/config')
  replyToApi = vi.fn(async url => response(url === '/api/exchanges'
      ? { exchanges }
      : url.includes('/config') ? { productId: 'BTC-USDC', regime: {} }
        : url.includes('/regime/status') ? { status: { isRunning: false } }
          : url.includes('/regime/manual-trades') ? { success: true, trades: [] } : {}))
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/exchanges',
    'GET /api/presets/aggressiveness',
    'GET /api/sentinel/status',
  ], replyToApi)
})
afterEach(() => { vi.restoreAllMocks() })

function openSelector() {
  const trigger = document.querySelector('.exchange-selector > button')
  trigger.focus()
  fireEvent.click(trigger)
  return trigger
}

it('updates the fund header immediately on pushed auto-close and reopen', async () => {
  replyToApi.mockImplementation(async url => response(url === '/api/exchanges' ? { exchanges } : {
    status: { isRunning: true, lifecycle: { lifecycle: 'draining' } },
  }))
  render(<BrowserRouter><App /></BrowserRouter>)
  await screen.findByText('Draining')
  const subNav = within(screen.getByRole('navigation', { name: 'Fund views' }))
  expect(subNav.getByRole('button', { name: 'Stop' })).toBeTruthy()
  const pushState = lifecycle => socket.emit('regime:state', {
    exchange: 'coinbase', pair: 'BTC-USDC', isRunning: false, isDryRun: false, lifecycle,
  })
  act(() => pushState('closed'))
  expect(screen.getByRole('button', { name: 'Reopen' })).toBeTruthy()
  expect(subNav.getByText('Closed')).toBeTruthy()
  expect(subNav.queryByText('Draining')).toBeNull()
  act(() => pushState('active'))
  expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy()
  expect(subNav.getByText('Off')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull()
  expect(fetch.mock.calls.filter(([url]) => url.includes('/regime/status'))).toHaveLength(1)
})

for (const action of ['coinbase BTC-USDC Off', 'Refresh Exchanges', 'Add Fund']) {
  it(`focuses the persistent selector before ${action}'s callback and popup removal`, () => {
    let trigger
    const callback = vi.fn(() => {
      expect(document.activeElement).toBe(trigger)
      expect(trigger.isConnected).toBe(true)
    })
    render(<ExchangeSelector currentExchange="coinbase" currentPair="BTC-USDC" exchanges={exchanges} onChange={callback} onRefresh={callback} onAddFund={callback} />)
    trigger = openSelector()
    const option = screen.getByRole('button', { name: new RegExp(action) })
    option.focus()
    fireEvent.click(option)
    expect(callback).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(trigger)
    expect(document.getElementById('exchange-selector-options')).toBeNull()
  })
}

it('captures the selector as the dialog return target before the invoker unmounts', async () => {
  // A jsdom stub checks React handoff order only; Chromium verifies native
  // showModal, Escape, Cancel and stable Funds-page launch separately.
  function Harness() {
    const [open, setOpen] = useState(false)
    return <><ExchangeSelector currentExchange="coinbase" exchanges={exchanges} onChange={() => {}} onAddFund={() => setOpen(true)} />
      {open && <ModalDialog onClose={() => setOpen(false)} labelledBy="title"><h2 id="title">Add Fund</h2><button onClick={() => setOpen(false)}>Cancel</button></ModalDialog>}</>
  }
  render(<Harness />)
  const trigger = openSelector()
  const invoker = screen.getByRole('button', { name: 'Add Fund' })
  invoker.focus()
  fireEvent.click(invoker)
  expect(invoker.isConnected).toBe(false)
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(document.activeElement).toBe(trigger))
})

it('hands mobile navigation focus to the committed loading landmark once, including same-route activation', async () => {
  render(<BrowserRouter><App /></BrowserRouter>)
  const main = screen.getByRole('main')
  const announcer = document.querySelector('[data-route-announcer]')
  expect(announcer).toBeTruthy()
  expect(announcer.getAttribute('role')).toBe('status')
  expect(announcer.getAttribute('aria-live')).toBe('polite')
  expect(announcer.getAttribute('aria-atomic')).toBe('true')
  // Initial page load does not programmatically focus main or announce a route.
  expect(document.activeElement).not.toBe(main)
  expect(announcer.textContent).toBe('')

  const toggle = screen.getByRole('button', { name: 'Toggle menu' })
  fireEvent.click(toggle)
  const mobile = screen.getAllByRole('navigation', { name: 'Sections' }).at(-1)
  const link = within(mobile).getByRole('link', { name: 'Notifications' })
  link.focus()
  fireEvent.click(link)
  expect(window.location.pathname).toBe('/notifications')
  expect(within(main).getByText('Loading...')).toBeTruthy()
  expect(document.activeElement).toBe(main)
  expect(link.isConnected).toBe(false)
  // Transient loading title must not be announced by the router live region.
  expect(announcer.textContent).toBe('')

  // Focus chosen while the lazy import loads must survive its completion,
  // while the resolved page title is announced once.
  toggle.focus()
  await act(async () => lazyRoute.resolve())
  await screen.findByRole('button', { name: 'Destination settings' })
  expect(document.activeElement).toBe(toggle)
  await waitFor(() => expect(announcer.textContent).toBe('Telegram Notifications'))

  fireEvent.click(toggle)
  const sameRoute = within(screen.getAllByRole('navigation', { name: 'Sections' }).at(-1)).getByRole('link', { name: 'Notifications' })
  sameRoute.focus()
  fireEvent.click(sameRoute)
  expect(document.activeElement).toBe(main)

  const destination = screen.getByRole('button', { name: 'Destination settings' })
  destination.focus()
  // A pushed status change rerenders the shell without new nav intent.
  await act(async () => socket.emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC', isRunning: true, isDryRun: false, lifecycle: 'active' }))
  expect(document.activeElement).toBe(destination)
})

it('preserves modified links and focuses main on desktop, sub-nav, programmatic, and history route changes', async () => {
  let routerNavigate
  function CaptureNavigate() {
    routerNavigate = useNavigate()
    return null
  }
  render(<BrowserRouter><CaptureNavigate /><App /></BrowserRouter>)
  const main = screen.getByRole('main')
  const announcer = document.querySelector('[data-route-announcer]')
  expect(document.activeElement).not.toBe(main)
  expect(announcer.textContent).toBe('')

  fireEvent.click(screen.getByRole('button', { name: 'Toggle menu' }))
  const mobile = screen.getAllByRole('navigation', { name: 'Sections' }).at(-1)
  const link = within(mobile).getByRole('link', { name: 'Notifications' })
  link.focus()
  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
    fireEvent.click(link, { [modifier]: true })
    expect(window.location.pathname).toBe('/coinbase/BTC-USDC/config')
    expect(link.isConnected).toBe(true)
    expect(document.activeElement).toBe(link)
  }
  // Close mobile menu before testing desktop navigation.
  fireEvent.click(screen.getByRole('button', { name: 'Toggle menu' }))

  // Fund sub-nav link moves focus to main and announces destination title.
  const subNav = within(screen.getByRole('navigation', { name: 'Fund views' }))
  const txLink = subNav.getByRole('link', { name: 'Transactions' })
  txLink.focus()
  fireEvent.click(txLink)
  await waitFor(() => expect(window.location.pathname).toBe('/coinbase/BTC-USDC/transactions'))
  expect(document.activeElement).toBe(main)
  await waitFor(() => expect(announcer.textContent).toBe('Transactions - coinbase/BTC-USDC'))

  // Query-only and hash-only changes on the same pathname do not move focus.
  const desktop = screen.getAllByRole('navigation', { name: 'Sections' })[0]
  const ordinary = within(desktop).getByRole('link', { name: 'Notifications' })
  ordinary.focus()
  act(() => { routerNavigate('/coinbase/BTC-USDC/transactions?page=2') })
  expect(document.activeElement).toBe(ordinary)
  act(() => { routerNavigate('/coinbase/BTC-USDC/transactions?page=2#details') })
  expect(document.activeElement).toBe(ordinary)

  // Desktop nav link moves focus to main and announces destination title.
  fireEvent.click(ordinary)
  await waitFor(() => expect(window.location.pathname).toBe('/notifications'))
  expect(document.activeElement).toBe(main)
  await waitFor(() => expect(announcer.textContent).toBe('Telegram Notifications'))

  // Programmatic navigation moves focus to main and announces destination title.
  ordinary.focus()
  act(() => { routerNavigate('/presets') })
  await waitFor(() => expect(window.location.pathname).toBe('/presets'))
  expect(document.activeElement).toBe(main)
  await waitFor(() => expect(announcer.textContent).toBe('Aggressiveness Presets'))

  // Browser history (popstate) moves focus to main and announces destination title.
  ordinary.focus()
  act(() => {
    window.history.replaceState({}, '', '/backups')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  expect(document.activeElement).toBe(main)
  await waitFor(() => expect(announcer.textContent).toBe('Backups'))
})
