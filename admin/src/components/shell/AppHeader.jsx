import { useEffect, useRef } from 'react'
import { Link, NavLink } from '../../lib/router'
import { useLocation } from '../../lib/routerContext'
import Button from '../ui/Button'

// Top-level section links, rendered in both the desktop bar and the mobile menu.
const SECTION_LINKS = [
  { to: '/', label: 'Funds' },
  { to: '/keys', label: 'Exchange Keys' },
  { to: '/notifications', label: 'Notifications' },
  { to: '/backups', label: 'Backups' },
  { to: '/systems', label: 'Systems' },
  { to: '/updown', label: 'UpDown' },
  { to: '/sentinel', label: 'Sentinel' },
  { to: '/arbitrage', label: 'Arbitrage' },
  { to: '/ai', label: 'AI Providers' },
  { to: '/gateway', label: 'Gateway' },
]

// First path segments owned by the other sections; every other multi-segment
// path (/:exchange/:pair/*) is a fund page.
const NON_FUND_ROOTS = new Set([...SECTION_LINKS.map(({ to }) => to.split('/')[1]).filter(Boolean), 'presets'])

const isFundsPath = (pathname) => {
  const [root, pair] = pathname.split('/').filter(Boolean)
  return !root || root === 'presets' || (!!pair && !NON_FUND_ROOTS.has(root))
}

export default function AppHeader({
  mobileMenuOpen,
  onToggleMobileMenu,
  onMobileSection,
  backgroundWarning = null,
  onDismissBackgroundWarning,
}) {
  const { pathname } = useLocation()
  const menuButtonRef = useRef(null)
  const activeFor = (to) => (to === '/' ? isFundsPath(pathname) : undefined)

  useEffect(() => {
    if (!mobileMenuOpen) return
    const handleKeyDown = (event) => {
      // Escape inside an open dialog belongs to that dialog (it closes it and
      // returns focus to the menu link); leave the menu open.
      if (event.key === 'Escape' && !(event.target instanceof Element && event.target.closest('dialog'))) {
        event.preventDefault()
        menuButtonRef.current?.focus()
        onToggleMobileMenu()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [mobileMenuOpen, onToggleMobileMenu])

  return (
    <header className="bg-gray-800 border-b border-gray-700">
      <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 py-2 md:py-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 xl:gap-3">
          {/* Top row: Title + Exchange selector */}
          <div className="flex items-center justify-between">
            <Link to="/" className="text-lg md:text-2xl font-bold text-white hover:text-gray-200 flex items-center gap-2 whitespace-nowrap min-w-0 shrink">
              <svg viewBox="0 0 32 32" className="w-6 h-6 md:w-8 md:h-8 shrink-0" aria-hidden="true">
                {/* Outer orbit ring */}
                <ellipse cx="16" cy="16" rx="14" ry="5" fill="none" stroke="#6366f1" strokeWidth="0.8" opacity="0.5" transform="rotate(-20 16 16)" />
                {/* Middle orbit ring */}
                <ellipse cx="16" cy="16" rx="10" ry="4" fill="none" stroke="#818cf8" strokeWidth="0.8" opacity="0.6" transform="rotate(25 16 16)" />
                {/* Core glow */}
                <circle cx="16" cy="16" r="5" fill="url(#cmCoreGlow)" />
                {/* Bright core */}
                <circle cx="16" cy="16" r="2.5" fill="#e0e7ff" />
                {/* Orbiting body */}
                <circle cx="27" cy="12" r="1.5" fill="#a5b4fc" />
                <defs>
                  <radialGradient id="cmCoreGlow">
                    <stop offset="0%" stopColor="#c7d2fe" />
                    <stop offset="60%" stopColor="#6366f1" />
                    <stop offset="100%" stopColor="#6366f1" stopOpacity="0" />
                  </radialGradient>
                </defs>
              </svg>
              Critical Mass
            </Link>
            <div className="flex items-center gap-1.5 lg:hidden shrink-0">
              {/* Hamburger menu button for mobile */}
              {/* eslint-disable-next-line no-restricted-syntax -- mobile menu toggle */}
              <button
                ref={menuButtonRef}
                type="button"
                aria-expanded={mobileMenuOpen}
                aria-controls="mobile-section-nav"
                onClick={() => onToggleMobileMenu()}
                className="min-h-11 min-w-11 p-2 text-gray-400 hover:text-white transition-colors inline-flex items-center justify-center"
                aria-label="Toggle menu"
              >
                {mobileMenuOpen ? (
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                ) : (
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          {/* Bottom row on mobile / Right side on desktop */}
          <div className="hidden lg:flex items-center justify-end gap-2 xl:gap-4 min-w-0">
            <nav aria-label="Sections" className="flex items-center justify-end gap-1 xl:gap-4">
              {SECTION_LINKS.map(({ to, label }) => (
                <NavLink
                  key={to}
                  to={to}
                  active={activeFor(to)}
                  className={({ isActive }) => `min-h-11 inline-flex items-center px-2 xl:px-3 py-1.5 text-xs xl:text-sm hover:text-white transition-colors whitespace-nowrap ${isActive ? 'text-white underline underline-offset-4 decoration-blue-500' : 'text-gray-400'}`}
                >
                  {label}
                </NavLink>
              ))}
            </nav>
          </div>
        </div>

        {/* Mobile menu dropdown */}
        {mobileMenuOpen && (
          <nav id="mobile-section-nav" aria-label="Sections" className="lg:hidden mt-2 pt-2 border-t border-gray-700 flex flex-col gap-1">
            {SECTION_LINKS.map(({ to, label }) => (
              <NavLink
                key={to}
                to={to}
                active={activeFor(to)}
                onNavigate={() => onMobileSection(to)}
                className={({ isActive }) => `min-h-11 px-3 py-2 text-sm hover:text-white hover:bg-gray-700 rounded-sm transition-colors flex items-center ${isActive ? 'text-white bg-gray-700 forced-colors:underline' : 'text-gray-400'}`}
              >
                {label}
              </NavLink>
            ))}
          </nav>
        )}
      </div>
      {backgroundWarning && (
        <div className="border-t border-amber-700/40 bg-amber-950/60">
          <div
            role="status"
            data-testid="background-warning-indicator"
            className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 py-2 flex items-center justify-between gap-3 text-xs sm:text-sm text-amber-200"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <svg
                aria-hidden="true"
                className="w-4 h-4 text-amber-400 shrink-0"
                fill="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  fillRule="evenodd"
                  clipRule="evenodd"
                  d="M9.401 3.003c1.155-2 4.043-2 5.197 0l7.355 12.748c1.154 2-.29 4.5-2.599 4.5H4.645c-2.309 0-3.752-2.5-2.598-4.5L9.4 3.003zM12 8.25a.75.75 0 01.75.75v3.75a.75.75 0 01-1.5 0V9a.75.75 0 01.75-.75zm0 8.25a.75.75 0 100-1.5.75.75 0 000 1.5z"
                />
              </svg>
              <span className="wrap-break-word">{backgroundWarning}</span>
            </div>
            {onDismissBackgroundWarning && (
              <Button
                type="button"
                variant="quiet-muted"
                size="xs"
                onClick={onDismissBackgroundWarning}
                aria-label="Dismiss background status notice"
                className="shrink-0 text-amber-200 hover:text-white"
              >
                Dismiss
              </Button>
            )}
          </div>
        </div>
      )}
    </header>
  )
}
