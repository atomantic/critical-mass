import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, cleanup as unmountRendered } from '@testing-library/react'
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes } from '../src/lib/router'
import { RouterContext, useLocation, useNavigate, useUnsavedChanges, DEFAULT_HASH_TARGET_TIMEOUT_MS } from '../src/lib/routerContext'

// Mirrors the shape of admin/src/App.jsx's route table, including its
// declaration order: param routes are declared BEFORE the static
// /updown/analysis and /gateway/logs pages, so matching must rank by
// specificity rather than taking the first declared match.
function AppRoutes({ dcaRoutes = false }) {
  return (
    <Routes>
      <Route path="/" element={<div>overview</div>} />
      <Route path="/:exchange/:pair" element={<div>fund dashboard</div>} />
      <Route path="/:exchange/:pair/config" element={<div>fund config</div>} />
      {dcaRoutes && <>
        <Route path="/:exchange/:pair/backtest" element={<div>fund backtest</div>} />
      </>}
      <Route path="/notifications" element={<div>notifications</div>} />
      <Route path="/updown/analysis" element={<div>updown analysis</div>} />
      <Route path="/updown" element={<div>updown</div>} />
      <Route path="/gateway" element={<div>gateway</div>} />
      <Route path="/gateway/logs" element={<div>gateway logs</div>} />
      <Route path="/:exchange" element={<Navigate to="/coinbase/BTC-USDC" replace />} />
      <Route path="*" element={<Navigate to="/coinbase/BTC-USDC" replace />} />
    </Routes>
  )
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="path">{location.pathname}</output>
}

function renderAt(pathname, ui = <AppRoutes />) {
  window.history.replaceState({}, '', pathname)
  return render(<BrowserRouter>{ui}<LocationProbe /></BrowserRouter>)
}

const currentPath = () => screen.getByTestId('path').textContent

afterEach(() => {
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

describe('admin router', () => {
  it.each([
    ['/', 'overview'],
    ['/coinbase/BTC-USDC', 'fund dashboard'],
    ['/coinbase/BTC-USDC/config', 'fund config'],
    ['/notifications', 'notifications'],
    ['/updown', 'updown'],
    ['/updown/analysis', 'updown analysis'],
    ['/gateway', 'gateway'],
    ['/gateway/logs', 'gateway logs'],
  ])('resolves %s', (pathname, text) => {
    renderAt(pathname)
    expect(screen.getByText(text)).toBeTruthy()
  })

  it('ignores trailing slashes and matches static segments case-insensitively', () => {
    renderAt('/updown/analysis/')
    expect(screen.getByText('updown analysis')).toBeTruthy()
    unmountRendered()
    renderAt('/Notifications')
    expect(screen.getByText('notifications')).toBeTruthy()
  })

  it('matches percent-encoded segments without changing the reported pathname', () => {
    renderAt('/coinbase/BTC%20USDC/config')
    expect(screen.getByText('fund config')).toBeTruthy()
    expect(currentPath()).toBe('/coinbase/BTC%20USDC/config')
  })

  it('keeps an encoded slash inside one segment', () => {
    renderAt('/coinbase/BTC%2FUSDC')
    expect(screen.getByText('fund dashboard')).toBeTruthy()
  })

  it.each(['/gateway//logs', '/coinbase//BTC-USDC'])('sends repeated interior slashes (%s) to the fallback', (pathname) => {
    renderAt(pathname)
    expect(currentPath()).toBe('/coinbase/BTC-USDC')
  })

  it('includes routes nested in conditional fragments', () => {
    renderAt('/coinbase/BTC-USDC/backtest', <AppRoutes dcaRoutes />)
    expect(screen.getByText('fund backtest')).toBeTruthy()
  })

  it('redirects /:exchange with replace', () => {
    window.history.replaceState({}, '', '/coinbase')
    const pushState = vi.spyOn(window.history, 'pushState')
    render(<BrowserRouter><AppRoutes /><LocationProbe /></BrowserRouter>)
    expect(screen.getByText('fund dashboard')).toBeTruthy()
    expect(window.location.pathname).toBe('/coinbase/BTC-USDC')
    expect(pushState).not.toHaveBeenCalled()
  })

  it('redirects unknown routes through the * fallback', () => {
    renderAt('/no/such/page/here')
    expect(screen.getByText('fund dashboard')).toBeTruthy()
    expect(currentPath()).toBe('/coinbase/BTC-USDC')
  })

  it('follows back/forward navigation via popstate', async () => {
    renderAt('/updown', <><AppRoutes /><Link to="/gateway">go gateway</Link></>)
    fireEvent.click(screen.getByText('go gateway'))
    expect(screen.getByText('gateway')).toBeTruthy()
    await act(async () => {
      window.history.back()
      await new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
    })
    expect(screen.getByText('updown')).toBeTruthy()
    expect(currentPath()).toBe('/updown')
  })

  it('keeps the indexed history entry on cancelled Back and traverses it on confirmation', async () => {
    function Draft() {
      useUnsavedChanges(useLocation().pathname === '/fund/config')
      return <Link to="/fund/config">edit fund</Link>
    }
    renderAt('/gateway', <Draft />)
    fireEvent.click(screen.getByText('edit fund'))
    expect(currentPath()).toBe('/fund/config')
    const unload = new Event('beforeunload', { cancelable: true })
    expect(window.dispatchEvent(unload)).toBe(false)

    window.history.back()
    await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
    expect(window.location.pathname).toBe('/fund/config')
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
    expect(currentPath()).toBe('/fund/config')

    window.history.back()
    await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
    fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))
    await waitFor(() => expect(currentPath()).toBe('/gateway'))
    window.history.forward()
    await waitFor(() => expect(currentPath()).toBe('/fund/config'))
  })

  it('navigates programmatically, with and without replace', () => {
    function Buttons() {
      const navigate = useNavigate()
      return <>
        <button onClick={() => navigate('/gateway')}>push</button>
        <button onClick={() => navigate('/updown', { replace: true })}>replace</button>
      </>
    }
    renderAt('/', <><AppRoutes /><Buttons /></>)
    const pushState = vi.spyOn(window.history, 'pushState')
    const replaceState = vi.spyOn(window.history, 'replaceState')
    fireEvent.click(screen.getByText('push'))
    expect(screen.getByText('gateway')).toBeTruthy()
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(replaceState).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('replace'))
    expect(screen.getByText('updown')).toBeTruthy()
    expect(pushState).toHaveBeenCalledTimes(1)
    expect(replaceState).toHaveBeenCalledTimes(1)
  })

  describe('Link', () => {
    const renderLink = (props = {}) => renderAt('/', <><AppRoutes /><Link to="/gateway" className="nav" {...props}>go gateway</Link></>)

    it('renders an anchor with href and passes props through', () => {
      renderLink({ title: 'Gateway' })
      const link = screen.getByText('go gateway')
      expect(link.tagName).toBe('A')
      expect(link.getAttribute('href')).toBe('/gateway')
      expect(link.className).toBe('nav')
      expect(link.getAttribute('title')).toBe('Gateway')
    })

    it('intercepts plain left clicks and runs onClick', () => {
      let clicked = 0
      renderLink({ onClick: () => { clicked++ } })
      const event = fireEvent.click(screen.getByText('go gateway'))
      expect(event).toBe(false) // default prevented
      expect(clicked).toBe(1)
      expect(currentPath()).toBe('/gateway')
    })

    it.each([
      ['meta', { metaKey: true }],
      ['ctrl', { ctrlKey: true }],
      ['shift', { shiftKey: true }],
      ['alt', { altKey: true }],
      ['middle', { button: 1 }],
    ])('lets %s clicks open normally', (_name, init) => {
      renderLink()
      const event = fireEvent.click(screen.getByText('go gateway'), init)
      expect(event).toBe(true) // default not prevented
      expect(currentPath()).toBe('/')
    })

    it('replaces instead of pushing when linking to the current URL', () => {
      renderAt('/gateway', <><AppRoutes /><Link to="/gateway">go gateway</Link><Link to="/gateway" replace={false}>force push</Link></>)
      const pushState = vi.spyOn(window.history, 'pushState')
      const replaceState = vi.spyOn(window.history, 'replaceState')
      fireEvent.click(screen.getByText('go gateway'))
      expect(pushState).not.toHaveBeenCalled()
      expect(replaceState).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByText('force push'))
      expect(pushState).toHaveBeenCalledTimes(1)
    })

    it('lets target=_blank and onClick preventDefault through', () => {
      renderLink({ target: '_blank' })
      expect(fireEvent.click(screen.getByText('go gateway'))).toBe(true)
      expect(currentPath()).toBe('/')
      unmountRendered()
      renderLink({ onClick: (event) => event.preventDefault() })
      fireEvent.click(screen.getByText('go gateway'))
      expect(currentPath()).toBe('/')
    })
  })

  describe('NavLink', () => {
    const renderNav = (pathname) => renderAt(pathname, <>
      <NavLink to="/" end className={({ isActive }) => (isActive ? 'on' : 'off')} activeClassName="active">Funds</NavLink>
      <NavLink to="/gateway" activeClassName="active">Gateway</NavLink>
      <NavLink to="/gateway/logs" activeClassName="active">Logs</NavLink>
    </>)

    it('marks only the current section with aria-current and the active class', () => {
      renderNav('/gateway')
      const gateway = screen.getByText('Gateway')
      expect(gateway.getAttribute('aria-current')).toBe('page')
      expect(gateway.className).toBe('active')
      expect(screen.getByText('Funds').getAttribute('aria-current')).toBeNull()
      expect(screen.getByText('Funds').className).toBe('off')
    })

    it('matches nested paths unless end is set', () => {
      renderNav('/gateway/logs')
      expect(screen.getByText('Gateway').getAttribute('aria-current')).toBe('page')
      expect(screen.getByText('Logs').getAttribute('aria-current')).toBe('page')
    })

    it('treats the root link as active only on the exact root path', () => {
      renderNav('/gateway')
      expect(screen.getByText('Funds').getAttribute('aria-current')).toBeNull()
    })
  })

  describe('route status announcer', () => {
    function AnnouncingApp() {
      const navigate = useNavigate()
      const { pathname } = useLocation()
      const announceRoute = React.useContext(RouterContext)?.announceRoute
      React.useEffect(() => {
        if (pathname === '/loading-step') {
          announceRoute?.('Loading...')
          return
        }
        const titles = {
          '/': 'Funds',
          '/gateway': 'Gateway access',
          '/gateway/logs': 'Gateway Logs',
          '/same-a': 'Shared Title',
          '/same-b': 'Shared Title',
        }
        announceRoute?.(titles[pathname])
      }, [announceRoute, pathname])
      return (
        <div>
          <Link to="/gateway">Gateway</Link>
          <Link to="/gateway/logs">Logs</Link>
          <Link to="/loading-step">Loading step</Link>
          <Link to="/same-a">Same A</Link>
          <Link to="/same-b">Same B</Link>
          <button type="button" onClick={() => navigate('/gateway?tab=keys')}>Query only</button>
          <button type="button" onClick={() => announceRoute?.('Resolved After Loading')}>Resolve loading</button>
        </div>
      )
    }

    it('renders one persistent polite status region that stays empty on initial load and announces committed routes', async () => {
      renderAt('/', <AnnouncingApp />)
      const announcer = document.querySelector('[data-route-announcer]')
      expect(announcer).toBeTruthy()
      expect(announcer.getAttribute('role')).toBe('status')
      expect(announcer.getAttribute('aria-live')).toBe('polite')
      expect(announcer.getAttribute('aria-atomic')).toBe('true')
      expect(announcer.className).toContain('sr-only')
      expect(announcer.textContent).toBe('')

      fireEvent.click(screen.getByText('Gateway'))
      await waitFor(() => expect(announcer.textContent).toBe('Gateway access'))
      // Same persistent node remains mounted across navigations.
      expect(document.querySelector('[data-route-announcer]')).toBe(announcer)

      // Query-only change does not clear or re-announce.
      fireEvent.click(screen.getByText('Query only'))
      expect(announcer.textContent).toBe('Gateway access')

      // Transient loading titles are ignored until a real title arrives.
      fireEvent.click(screen.getByText('Loading step'))
      expect(announcer.textContent).toBe('')
      fireEvent.click(screen.getByText('Resolve loading'))
      await waitFor(() => expect(announcer.textContent).toBe('Resolved After Loading'))

      // Consecutive routes with identical titles clear and re-set cleanly.
      fireEvent.click(screen.getByText('Same A'))
      await waitFor(() => expect(announcer.textContent).toBe('Shared Title'))
      fireEvent.click(screen.getByText('Same B'))
      expect(announcer.textContent).toBe('')
      await waitFor(() => expect(announcer.textContent).toBe('Shared Title'))
    })

    it('does not announce until a blocked unsaved-changes navigation is confirmed', async () => {
      function Guarded() {
        const { pathname } = useLocation()
        const announceRoute = React.useContext(RouterContext)?.announceRoute
        useUnsavedChanges(pathname === '/fund/config')
        React.useEffect(() => {
          announceRoute?.(pathname === '/fund/config' ? 'Configuration' : 'Gateway access')
        }, [announceRoute, pathname])
        return <Link to="/gateway">Leave</Link>
      }
      renderAt('/fund/config', <Guarded />)
      const announcer = document.querySelector('[data-route-announcer]')
      expect(announcer.textContent).toBe('')

      fireEvent.click(screen.getByText('Leave'))
      await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
      expect(announcer.textContent).toBe('')

      fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
      expect(announcer.textContent).toBe('')

      fireEvent.click(screen.getByText('Leave'))
      await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
      fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))
      await waitFor(() => expect(announcer.textContent).toBe('Gateway access'))
    })
  })

  describe('scroll restoration on route changes', () => {
    it('resets window scroll instantly on committed pathname changes and skips initial mount and query-only updates', () => {
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      function Controls() {
        const navigate = useNavigate()
        return (
          <>
            <Link to="/gateway">Gateway</Link>
            <button type="button" onClick={() => navigate('/gateway?tab=keys', { replace: true })}>Query replace</button>
            <button type="button" onClick={() => navigate('/updown', { replace: true })}>Replace pathname</button>
          </>
        )
      }
      renderAt('/', <><AppRoutes /><Controls /></>)
      expect(scrollTo).not.toHaveBeenCalled()

      fireEvent.click(screen.getByText('Gateway'))
      expect(screen.getByText('gateway')).toBeTruthy()
      expect(scrollTo).toHaveBeenCalledTimes(1)
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: 'instant' })

      // Same-pathname query update via replace: true preserves scroll.
      fireEvent.click(screen.getByText('Query replace'))
      expect(window.location.search).toBe('?tab=keys')
      expect(scrollTo).toHaveBeenCalledTimes(1)

      // Pathname change via replace: true resets scroll to top left.
      fireEvent.click(screen.getByText('Replace pathname'))
      expect(screen.getByText('updown')).toBeTruthy()
      expect(scrollTo).toHaveBeenCalledTimes(2)
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: 'instant' })
    })

    it('scrolls matching hash targets into view instead of scrolling to (0, 0), and falls back on missing targets', () => {
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      const scrollIntoView = vi.fn()
      const originalScrollIntoView = Element.prototype.scrollIntoView
      Element.prototype.scrollIntoView = scrollIntoView

      try {
        function HashRoutes() {
          const navigate = useNavigate()
          return (
            <>
              <Routes>
                <Route path="/" element={<div>home</div>} />
                <Route path="/docs" element={<div><section id="section-two">Section Two</section><section id="encoded section">Encoded</section></div>} />
              </Routes>
              <Link to="/docs#section-two">Docs Section</Link>
              <button type="button" onClick={() => navigate('/docs#encoded%20section')}>Same path hash</button>
              <button type="button" onClick={() => navigate('/docs#missing-same-path')}>Same path missing hash</button>
              <button type="button" onClick={() => navigate('/#missing-other-path')}>Other path missing hash</button>
            </>
          )
        }
        renderAt('/', <HashRoutes />)

        fireEvent.click(screen.getByText('Docs Section'))
        const target = document.getElementById('section-two')
        expect(target).toBeTruthy()
        expect(scrollIntoView).toHaveBeenCalledTimes(1)
        expect(scrollIntoView.mock.instances[0]).toBe(target)
        expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'instant', block: 'start' })
        expect(scrollTo).not.toHaveBeenCalled()

        // Same-pathname hash update scrolls the decoded element into view without window.scrollTo.
        fireEvent.click(screen.getByText('Same path hash'))
        const encodedTarget = document.getElementById('encoded section')
        expect(scrollIntoView).toHaveBeenCalledTimes(2)
        expect(scrollIntoView.mock.instances[1]).toBe(encodedTarget)
        expect(scrollTo).not.toHaveBeenCalled()

        // Same-pathname missing hash does not jump to top.
        fireEvent.click(screen.getByText('Same path missing hash'))
        expect(scrollIntoView).toHaveBeenCalledTimes(2)
        expect(scrollTo).not.toHaveBeenCalled()

        // Different-pathname missing hash falls back to instant top-left scroll.
        fireEvent.click(screen.getByText('Other path missing hash'))
        expect(scrollTo).toHaveBeenCalledTimes(1)
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: 'instant' })
      } finally {
        Element.prototype.scrollIntoView = originalScrollIntoView
      }
    })

    it('skips scroll changes when unsaved-changes confirmation blocks or cancels navigation, and resets after confirmation', async () => {
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      function Guarded() {
        useUnsavedChanges(useLocation().pathname === '/fund/config')
        return (
          <>
            <AppRoutes />
            <Link to="/gateway">Leave</Link>
          </>
        )
      }
      renderAt('/fund/config', <Guarded />)
      expect(scrollTo).not.toHaveBeenCalled()

      // Blocked click -> dialog appears, no scroll.
      fireEvent.click(screen.getByText('Leave'))
      await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
      expect(scrollTo).not.toHaveBeenCalled()

      // Cancel -> stays on page, no scroll.
      fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
      expect(currentPath()).toBe('/fund/config')
      expect(scrollTo).not.toHaveBeenCalled()

      // Confirm -> commits navigation and resets scroll once.
      fireEvent.click(screen.getByText('Leave'))
      await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })
      fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))
      await waitFor(() => expect(currentPath()).toBe('/gateway'))
      expect(scrollTo).toHaveBeenCalledTimes(1)
      expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: 'instant' })
    })

    it('scrolls a lazy Suspense hash target into view once it mounts in standalone BrowserRouter', async () => {
      const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
      const scrollIntoView = vi.fn()
      const originalScrollIntoView = Element.prototype.scrollIntoView
      Element.prototype.scrollIntoView = scrollIntoView

      try {
        const deferred = Promise.withResolvers()
        const LazyDocs = React.lazy(() => deferred.promise.then(() => ({
          default: () => <section id="lazy-target">Lazy target content</section>,
        })))

        function LazyHashApp() {
          const [tick, setTick] = React.useState(0)
          return (
            <>
              <React.Suspense fallback={<div>Loading route...</div>}>
                <Routes>
                  <Route path="/" element={<div>home</div>} />
                  <Route path="/lazy" element={<LazyDocs />} />
                </Routes>
              </React.Suspense>
              <Link to="/lazy#lazy-target">Go lazy hash</Link>
              <button type="button" onClick={() => setTick(t => t + 1)}>Rerender {tick}</button>
            </>
          )
        }

        renderAt('/', <LazyHashApp />)
        fireEvent.click(screen.getByText('Go lazy hash'))
        expect(screen.getByText('Loading route...')).toBeTruthy()
        expect(scrollTo).toHaveBeenCalledTimes(1)
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, left: 0, behavior: 'instant' })
        expect(scrollIntoView).not.toHaveBeenCalled()

        await act(async () => deferred.resolve())
        const target = await screen.findByText('Lazy target content')
        await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1))
        expect(scrollIntoView.mock.instances[0]).toBe(target)
        expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'instant', block: 'start' })
        expect(scrollTo).toHaveBeenCalledTimes(1)

        // Later unrelated rerenders do not re-trigger scrollIntoView.
        fireEvent.click(screen.getByText('Rerender 0'))
        expect(scrollIntoView).toHaveBeenCalledTimes(1)
      } finally {
        Element.prototype.scrollIntoView = originalScrollIntoView
      }
    })

    it('invalidates pending hash observation on route change, fragment removal, and bounded timeout', async () => {
      const scrollIntoView = vi.fn()
      const originalScrollIntoView = Element.prototype.scrollIntoView
      Element.prototype.scrollIntoView = scrollIntoView

      try {
        function DynamicTargetApp() {
          const navigate = useNavigate()
          const [showTarget, setShowTarget] = React.useState(false)
          return (
            <>
              <Routes>
                <Route path="/" element={<div>home</div>} />
                <Route path="/page-a" element={<div>page a</div>} />
                <Route path="/page-b" element={<div>page b</div>} />
              </Routes>
              {showTarget && <div id="late-target">Late target</div>}
              <button type="button" onClick={() => navigate('/page-a#late-target')}>To A hash</button>
              <button type="button" onClick={() => navigate('/page-b')}>To B</button>
              <button type="button" onClick={() => navigate('/page-a', { replace: true })}>Clear hash</button>
              <button type="button" onClick={() => setShowTarget(true)}>Mount target</button>
              <button type="button" onClick={() => setShowTarget(false)}>Unmount target</button>
            </>
          )
        }

        renderAt('/', <DynamicTargetApp />)

        // 1. Navigating to another route cancels the pending hash anchor.
        fireEvent.click(screen.getByText('To A hash'))
        fireEvent.click(screen.getByText('To B'))
        fireEvent.click(screen.getByText('Mount target'))
        await act(async () => { await Promise.resolve() })
        expect(scrollIntoView).not.toHaveBeenCalled()

        // Reset target before checking fragment removal.
        fireEvent.click(screen.getByText('Unmount target'))
        fireEvent.click(screen.getByText('To A hash'))
        fireEvent.click(screen.getByText('Clear hash'))
        fireEvent.click(screen.getByText('Mount target'))
        await act(async () => { await Promise.resolve() })
        expect(scrollIntoView).not.toHaveBeenCalled()

        // 2. Bounded timeout cancels observation if the target never mounts in time.
        fireEvent.click(screen.getByText('Unmount target'))
        vi.useFakeTimers()
        try {
          fireEvent.click(screen.getByText('To A hash'))
          vi.advanceTimersByTime(DEFAULT_HASH_TARGET_TIMEOUT_MS + 1)
          fireEvent.click(screen.getByText('Mount target'))
          await act(async () => { await Promise.resolve() })
          expect(scrollIntoView).not.toHaveBeenCalled()
        } finally {
          vi.useRealTimers()
        }
      } finally {
        Element.prototype.scrollIntoView = originalScrollIntoView
      }
    })
  })
})
