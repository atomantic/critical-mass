import React, { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import ExchangeSelector from '../src/components/ExchangeSelector'
import ModalDialog from '../src/components/ui/ModalDialog'
import PageHeader from '../src/components/ui/PageHeader'
import { BrowserRouter } from '../src/lib/router'
import { useNavigate, useUnsavedChanges } from '../src/lib/routerContext'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// The Simple DCA banner has its own tests (legacy-dca-notice.test.jsx).
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => false }))
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
const lazyRoute = vi.hoisted(() => {
  const { promise: ready, resolve } = Promise.withResolvers()
  return { ready, resolve }
})
const coldHashRoute = vi.hoisted(() => {
  const { promise: ready, resolve } = Promise.withResolvers()
  return { ready, resolve }
})
const coldRemovedHashRoute = vi.hoisted(() => {
  const { promise: ready, resolve } = Promise.withResolvers()
  return { ready, resolve }
})
const coldChangedHashRoute = vi.hoisted(() => {
  const { promise: ready, resolve } = Promise.withResolvers()
  return { ready, resolve }
})
vi.mock('../src/components/NotificationsConfig', async () => {
  await lazyRoute.ready
  return {
    default: () => (
      <>
        <PageHeader title="Telegram Notifications" />
        <button id="destination-settings">Destination settings</button>
      </>
    ),
  }
})
vi.mock('../src/components/Systems', async () => {
  await coldHashRoute.ready
  return {
    default: () => (
      <>
        <PageHeader title="Systems" />
        <button id="systems-target">Systems settings</button>
      </>
    ),
  }
})
vi.mock('../src/components/GatewayAccess', async () => {
  await coldRemovedHashRoute.ready
  return {
    default: () => (
      <>
        <PageHeader title="Gateway" />
        <section id="gateway-token">Gateway token</section>
      </>
    ),
  }
})
vi.mock('../src/components/ai/Providers', async () => {
  await coldChangedHashRoute.ready
  return {
    default: () => (
      <>
        <PageHeader title="AI Providers" />
        <section id="first-anchor">First anchor</section>
        <section id="second-anchor">Second anchor</section>
      </>
    ),
  }
})
vi.mock('../src/components/BackupRestore', () => ({
  default: () => (
    <>
      <PageHeader title="Backups" />
      <section id="backup-section">Backup details</section>
    </>
  ),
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

it('positions scroll before focusing #main-content with preventScroll, handles hash targets, preserves query-only scroll, and defers while mobile menu is open', async () => {
  const events = []
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
    events.push({ type: 'scrollTo', options })
  })
  const scrollIntoView = vi.fn(function onScrollIntoView(options) {
    if (this?.id) events.push({ type: 'scrollIntoView', id: this.id, options })
  })
  const originalScrollIntoView = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = scrollIntoView

  let routerNavigate
  function CaptureNavigate() {
    routerNavigate = useNavigate()
    return null
  }

  try {
    render(<BrowserRouter><CaptureNavigate /><App /></BrowserRouter>)
    const main = screen.getByRole('main')
    const originalFocus = main.focus.bind(main)
    const focusSpy = vi.spyOn(main, 'focus').mockImplementation((options) => {
      events.push({ type: 'focus', options })
      return originalFocus(options)
    })

    // Initial mount does not scroll or focus main.
    expect(scrollTo).not.toHaveBeenCalled()
    expect(focusSpy).not.toHaveBeenCalled()

    // 1. Pathname transition scrolls to (0, 0) instantly BEFORE focusing main with preventScroll: true.
    act(() => { routerNavigate('/presets') })
    await waitFor(() => expect(window.location.pathname).toBe('/presets'))
    expect(events).toEqual([
      { type: 'scrollTo', options: { top: 0, left: 0, behavior: 'instant' } },
      { type: 'focus', options: { preventScroll: true } },
    ])

    // 2. Query-only update via replace: true does not scroll or move focus.
    events.length = 0
    const desktop = screen.getAllByRole('navigation', { name: 'Sections' })[0]
    const backupsLink = within(desktop).getByRole('link', { name: 'Backups' })
    backupsLink.focus()
    act(() => { routerNavigate('/presets?filter=active', { replace: true }) })
    expect(window.location.search).toBe('?filter=active')
    expect(events).toEqual([])
    expect(document.activeElement).toBe(backupsLink)

    // 3. Pathname transition with a valid hash scrolls target into view instead of window.scrollTo,
    //    then focuses main with preventScroll: true.
    act(() => { routerNavigate('/backups#backup-section') })
    await waitFor(() => expect(window.location.pathname).toBe('/backups'))
    expect(events).toEqual([
      { type: 'scrollIntoView', id: 'backup-section', options: { behavior: 'instant', block: 'start' } },
      { type: 'focus', options: { preventScroll: true } },
    ])

    // 4. Route transition while mobile menu is open defers BOTH scroll and focus until drawer closes.
    events.length = 0
    const toggle = screen.getByRole('button', { name: 'Toggle menu' })
    fireEvent.click(toggle)
    act(() => { routerNavigate('/coinbase/BTC-USDC/transactions') })
    await waitFor(() => expect(window.location.pathname).toBe('/coinbase/BTC-USDC/transactions'))
    expect(events).toEqual([])

    // Closing the mobile drawer finalizes scroll before focus with preventScroll: true.
    fireEvent.click(toggle)
    expect(events).toEqual([
      { type: 'scrollTo', options: { top: 0, left: 0, behavior: 'instant' } },
      { type: 'focus', options: { preventScroll: true } },
    ])
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView
  }
})

it('does not reset scroll when unsaved changes block and cancel navigation in App', async () => {
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  function UnsavedBlocker() {
    useUnsavedChanges(true)
    return null
  }
  render(<BrowserRouter><UnsavedBlocker /><App /></BrowserRouter>)

  const desktop = screen.getAllByRole('navigation', { name: 'Sections' })[0]
  const backupsLink = within(desktop).getByRole('link', { name: 'Backups' })
  fireEvent.click(backupsLink)
  await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
  expect(scrollTo).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
  expect(window.location.pathname).toBe('/coinbase/BTC-USDC/config')
  expect(scrollTo).not.toHaveBeenCalled()
})

it('scrolls a cold lazy-route hash target into view once it mounts without stealing focus', async () => {
  const events = []
  const hashScrolls = []
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation((options) => {
    events.push({ type: 'scrollTo', options })
  })
  const originalScrollIntoView = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = vi.fn(function onScrollIntoView(options) {
    if (this?.id) {
      events.push({ type: 'scrollIntoView', id: this.id, options })
      hashScrolls.push({ target: this, options })
    }
  })

  let routerNavigate
  function CaptureNavigate() {
    routerNavigate = useNavigate()
    return null
  }

  try {
    render(<BrowserRouter><CaptureNavigate /><App /></BrowserRouter>)
    const main = screen.getByRole('main')
    const originalFocus = main.focus.bind(main)
    const focusSpy = vi.spyOn(main, 'focus').mockImplementation((options) => {
      events.push({ type: 'focus', options })
      return originalFocus(options)
    })

    // Cold navigation to a suspended lazy route with a hash fragment.
    act(() => { routerNavigate('/systems#systems-target') })
    expect(window.location.pathname).toBe('/systems')
    expect(window.location.hash).toBe('#systems-target')
    expect(within(main).getByText('Loading...')).toBeTruthy()
    expect(events).toEqual([
      { type: 'scrollTo', options: { top: 0, left: 0, behavior: 'instant' } },
      { type: 'focus', options: { preventScroll: true } },
    ])
    expect(hashScrolls).toHaveLength(0)

    // User moves focus elsewhere while the lazy route is loading; later mount must not steal focus.
    const toggle = screen.getByRole('button', { name: 'Toggle menu' })
    toggle.focus()
    expect(document.activeElement).toBe(toggle)

    // Resolve the lazy route: target mounts and is scrolled into view once, with no extra scrollTo or focus.
    await act(async () => coldHashRoute.resolve())
    const target = await screen.findByRole('button', { name: 'Systems settings' })
    await waitFor(() => expect(hashScrolls).toHaveLength(1))
    expect(hashScrolls[0]).toEqual({
      target,
      options: { behavior: 'instant', block: 'start' },
    })
    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(toggle)

    // Subsequent unrelated rerenders do not re-scroll or steal focus.
    await act(async () => socket.emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC', isRunning: true, isDryRun: false, lifecycle: 'active' }))
    expect(hashScrolls).toHaveLength(1)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(toggle)
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView
  }
})

it('invalidates a pending lazy-route hash anchor when the fragment is removed or changed before mount', async () => {
  const hashScrolls = []
  const originalScrollIntoView = Element.prototype.scrollIntoView
  Element.prototype.scrollIntoView = vi.fn(function onScrollIntoView(options) {
    if (this?.id) hashScrolls.push({ target: this, options })
  })

  let routerNavigate
  function CaptureNavigate() {
    routerNavigate = useNavigate()
    return null
  }

  try {
    render(<BrowserRouter><CaptureNavigate /><App /></BrowserRouter>)

    // 1. Removing the fragment before the lazy route resolves cancels the pending anchor.
    act(() => { routerNavigate('/gateway#gateway-token') })
    expect(window.location.hash).toBe('#gateway-token')
    act(() => { routerNavigate('/gateway', { replace: true }) })
    expect(window.location.hash).toBe('')

    await act(async () => coldRemovedHashRoute.resolve())
    await screen.findByText('Gateway token')
    await act(async () => { await Promise.resolve() })
    expect(hashScrolls).toHaveLength(0)

    // 2. Changing the fragment before the lazy route resolves honors only the latest fragment.
    act(() => { routerNavigate('/ai#first-anchor') })
    act(() => { routerNavigate('/ai#second-anchor', { replace: true }) })

    await act(async () => coldChangedHashRoute.resolve())
    const secondTarget = await screen.findByText('Second anchor')
    await waitFor(() => expect(hashScrolls).toHaveLength(1))
    expect(hashScrolls[0]).toEqual({
      target: secondTarget,
      options: { behavior: 'instant', block: 'start' },
    })
  } finally {
    Element.prototype.scrollIntoView = originalScrollIntoView
  }
})
