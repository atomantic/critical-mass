import { useEffect, useRef, useState } from 'react'
import { Link, NavLink } from '../../lib/router'
import { useLocation } from '../../lib/routerContext'

// Primary trading workspace links shown directly in the desktop bar and under Trading on mobile.
const PRIMARY_LINKS = [
  { to: '/', label: 'Funds' },
  { to: '/updown', label: 'UpDown' },
  { to: '/sentinel', label: 'Sentinel' },
  { to: '/arbitrage', label: 'Arbitrage' },
]

// Administration links grouped inside the Settings menu on desktop and under Settings on mobile.
const SETTINGS_LINKS = [
  { to: '/notifications', label: 'Notifications' },
  { to: '/backups', label: 'Backups' },
  { to: '/ai', label: 'AI Providers' },
  { to: '/gateway', label: 'Gateway' },
]

// Visual showcase link kept reachable as a subtle footer item inside Settings.
const SHOWCASE_LINK = { to: '/systems', label: 'Visual Showcase' }

const SETTINGS_ALL_LINKS = [...SETTINGS_LINKS, SHOWCASE_LINK]

// First path segments owned by the other sections; every other multi-segment
// path (/:exchange/:pair/*) is a fund page.
const NON_FUND_ROOTS = new Set([
  ...[...PRIMARY_LINKS, ...SETTINGS_ALL_LINKS].map(({ to }) => to.split('/')[1]).filter(Boolean),
  'presets',
])

const isFundsPath = (pathname) => {
  const [root, pair] = pathname.split('/').filter(Boolean)
  return !root || root === 'presets' || (!!pair && !NON_FUND_ROOTS.has(root))
}

const isSettingsPath = (pathname) => {
  const current = pathname.replace(/\/+$/, '') || '/'
  return SETTINGS_ALL_LINKS.some(({ to }) => current === to || current.startsWith(`${to}/`))
}

export default function AppHeader({ mobileMenuOpen, onToggleMobileMenu, onMobileSection }) {
  const { pathname } = useLocation()
  const menuButtonRef = useRef(null)
  const settingsRef = useRef(null)
  const settingsButtonRef = useRef(null)
  const [openForPath, setOpenForPath] = useState(null)
  const settingsOpen = openForPath === pathname
  const settingsActive = isSettingsPath(pathname)
  const activeFor = (to) => (to === '/' ? isFundsPath(pathname) : undefined)

  useEffect(() => {
    if (!mobileMenuOpen) return
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        menuButtonRef.current?.focus()
        onToggleMobileMenu()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [mobileMenuOpen, onToggleMobileMenu])

  useEffect(() => {
    if (!settingsOpen) return
    const handleClickOutside = (event) => {
      if (!settingsRef.current?.contains(event.target)) {
        setOpenForPath(null)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpenForPath(null)
        settingsButtonRef.current?.focus()
      }
    }
    document.addEventListener('click', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('click', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [settingsOpen])

  const closeSettings = () => setOpenForPath(null)
  const toggleSettings = () => setOpenForPath(settingsOpen ? null : pathname)

  return (
    <header className="bg-gray-800 border-b border-gray-700">
      <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 py-2 md:py-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 xl:gap-3">
          {/* Top row: Title + Mobile toggle */}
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

          {/* Right side on desktop: 4 trading workspaces + Settings dropdown */}
          <nav aria-label="Sections" className="hidden lg:flex items-center justify-end gap-1 xl:gap-4">
            {PRIMARY_LINKS.map(({ to, label }) => (
              <NavLink
                key={to}
                to={to}
                active={activeFor(to)}
                className={({ isActive }) => `min-h-11 inline-flex items-center px-2 xl:px-3 py-1.5 text-xs xl:text-sm hover:text-white transition-colors whitespace-nowrap ${isActive ? 'text-white underline underline-offset-4 decoration-blue-500' : 'text-gray-400'}`}
              >
                {label}
              </NavLink>
            ))}

            <div ref={settingsRef} className="relative">
              {/* eslint-disable-next-line no-restricted-syntax -- settings navigation disclosure trigger */}
              <button
                ref={settingsButtonRef}
                id="settings-menu-button"
                type="button"
                aria-expanded={settingsOpen}
                aria-haspopup="true"
                aria-controls="settings-dropdown-panel"
                onClick={toggleSettings}
                className={`min-h-11 inline-flex items-center gap-1.5 px-2 xl:px-3 py-1.5 text-xs xl:text-sm hover:text-white transition-colors whitespace-nowrap ${
                  settingsActive
                    ? 'text-white underline underline-offset-4 decoration-blue-500'
                    : settingsOpen
                      ? 'text-white'
                      : 'text-gray-400'
                }`}
              >
                <span>Settings</span>
                <svg
                  aria-hidden="true"
                  className={`w-4 h-4 text-gray-400 transition-transform ${settingsOpen ? 'rotate-180' : ''}`}
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z"
                    clipRule="evenodd"
                  />
                </svg>
              </button>

              {settingsOpen && (
                <div
                  id="settings-dropdown-panel"
                  aria-labelledby="settings-menu-button"
                  className="absolute right-0 mt-1.5 w-48 rounded-lg border border-gray-700 bg-gray-800 py-1.5 shadow-xl shadow-black/50 z-50"
                >
                  {SETTINGS_LINKS.map(({ to, label }) => (
                    <NavLink
                      key={to}
                      to={to}
                      onNavigate={closeSettings}
                      className={({ isActive }) => `block px-4 py-2 text-sm transition-colors hover:bg-gray-700 hover:text-white ${isActive ? 'bg-gray-700/70 text-white font-medium' : 'text-gray-200'}`}
                    >
                      {label}
                    </NavLink>
                  ))}
                  <div className="my-1.5 border-t border-gray-700" role="separator" />
                  <NavLink
                    to={SHOWCASE_LINK.to}
                    onNavigate={closeSettings}
                    className={({ isActive }) => `block px-4 py-2 text-sm transition-colors hover:bg-gray-700 hover:text-gray-200 ${isActive ? 'bg-gray-700/70 text-white font-medium' : 'text-gray-400'}`}
                  >
                    {SHOWCASE_LINK.label}
                  </NavLink>
                </div>
              )}
            </div>
          </nav>
        </div>

        {/* Mobile menu dropdown: Trading and Settings groups */}
        {mobileMenuOpen && (
          <nav id="mobile-section-nav" aria-label="Sections" className="lg:hidden mt-2 pt-2 border-t border-gray-700 flex flex-col gap-1">
            <div className="px-3 pt-1 pb-0.5 text-xs font-semibold uppercase tracking-wider text-gray-400">
              Trading
            </div>
            {PRIMARY_LINKS.map(({ to, label }) => (
              <NavLink
                key={to}
                to={to}
                active={activeFor(to)}
                onNavigate={() => onMobileSection(to)}
                className={({ isActive }) => `min-h-11 px-3 py-2 text-sm hover:text-white hover:bg-gray-700 rounded-sm transition-colors flex items-center ${isActive ? 'text-white bg-gray-700' : 'text-gray-400'}`}
              >
                {label}
              </NavLink>
            ))}

            <div className="mt-1 pt-2 border-t border-gray-700 px-3 pb-0.5 text-xs font-semibold uppercase tracking-wider text-gray-400">
              Settings
            </div>
            {SETTINGS_LINKS.map(({ to, label }) => (
              <NavLink
                key={to}
                to={to}
                onNavigate={() => onMobileSection(to)}
                className={({ isActive }) => `min-h-11 px-3 py-2 text-sm hover:text-white hover:bg-gray-700 rounded-sm transition-colors flex items-center ${isActive ? 'text-white bg-gray-700' : 'text-gray-400'}`}
              >
                {label}
              </NavLink>
            ))}
            <div className="my-1 border-t border-gray-700/60" role="separator" />
            <NavLink
              to={SHOWCASE_LINK.to}
              onNavigate={() => onMobileSection(SHOWCASE_LINK.to)}
              className={({ isActive }) => `min-h-11 px-3 py-2 text-sm hover:text-white hover:bg-gray-700 rounded-sm transition-colors flex items-center ${isActive ? 'text-white bg-gray-700' : 'text-gray-400'}`}
            >
              {SHOWCASE_LINK.label}
            </NavLink>
          </nav>
        )}
      </div>
    </header>
  )
}
