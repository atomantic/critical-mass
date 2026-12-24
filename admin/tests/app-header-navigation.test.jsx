import React, { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import AppHeader from '../src/components/shell/AppHeader'
import Overview from '../src/components/Overview'
import AggressivenessPresets from '../src/components/AggressivenessPresets'
import PageHeader from '../src/components/ui/PageHeader'
import { BrowserRouter } from '../src/lib/router'
import { renderWithToasts } from './renderWithToasts'
import { jsonReply, mockApi } from './fixtures/vitestApi'

vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))

afterEach(() => {
  cleanup()
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

function HeaderHarness({ initialPath = '/' }) {
  window.history.replaceState({}, '', initialPath)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  return (
    <BrowserRouter>
      <AppHeader
        mobileMenuOpen={mobileMenuOpen}
        onToggleMobileMenu={() => setMobileMenuOpen((open) => !open)}
        onMobileSection={() => setMobileMenuOpen(false)}
      />
    </BrowserRouter>
  )
}

describe('AppHeader grouped navigation', () => {
  it('renders 4 trading links and a Settings dropdown trigger on desktop', () => {
    render(<HeaderHarness initialPath="/" />)
    const desktopNav = screen.getByRole('navigation', { name: 'Sections' })
    const links = within(desktopNav).getAllByRole('link')
    expect(links.map((l) => l.textContent)).toEqual(['Funds', 'UpDown', 'Sentinel', 'Arbitrage'])

    const settingsBtn = within(desktopNav).getByRole('button', { name: 'Settings' })
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('link', { name: 'Notifications' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Visual Showcase' })).toBeNull()
  })

  it('opens Settings dropdown with admin routes and separated Visual Showcase, and closes on Escape or outside click', () => {
    render(<HeaderHarness initialPath="/" />)
    const desktopNav = screen.getByRole('navigation', { name: 'Sections' })
    const settingsBtn = within(desktopNav).getByRole('button', { name: 'Settings' })

    fireEvent.click(settingsBtn)
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('true')

    const panel = document.getElementById('settings-dropdown-panel')
    expect(panel).toBeTruthy()
    const menuLinks = within(panel).getAllByRole('link')
    expect(menuLinks.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Notifications', '/notifications'],
      ['Backups', '/backups'],
      ['AI Providers', '/ai'],
      ['Gateway', '/gateway'],
      ['Visual Showcase', '/systems'],
    ])
    expect(within(panel).getByRole('separator')).toBeTruthy()

    // Escape closes dropdown and returns focus to Settings button
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById('settings-dropdown-panel')).toBeNull()
    expect(document.activeElement).toBe(settingsBtn)

    // Outside click closes dropdown
    fireEvent.click(settingsBtn)
    expect(document.getElementById('settings-dropdown-panel')).toBeTruthy()
    fireEvent.click(document.body)
    expect(document.getElementById('settings-dropdown-panel')).toBeNull()
  })

  it.each(['/notifications', '/backups', '/ai', '/gateway', '/gateway/logs', '/systems'])(
    'highlights Settings trigger when %s is active',
    (path) => {
      render(<HeaderHarness initialPath={path} />)
      const settingsBtn = screen.getByRole('button', { name: 'Settings' })
      expect(settingsBtn.className).toContain('decoration-blue-500')
      expect(settingsBtn.className).toContain('text-white')
    },
  )

  it('keeps Funds active on /presets', () => {
    render(<HeaderHarness initialPath="/presets" />)
    const fundsLink = screen.getByRole('link', { name: 'Funds' })
    expect(fundsLink.getAttribute('aria-current')).toBe('page')
    expect(fundsLink.className).toContain('decoration-blue-500')
  })

  it('organizes the mobile menu into Trading and Settings groups', () => {
    render(<HeaderHarness initialPath="/" />)
    const toggle = screen.getByRole('button', { name: 'Toggle menu' })
    fireEvent.click(toggle)

    const mobileNav = document.getElementById('mobile-section-nav')
    expect(mobileNav).toBeTruthy()
    expect(within(mobileNav).getByText('Trading')).toBeTruthy()
    expect(within(mobileNav).getByText('Settings')).toBeTruthy()

    const links = within(mobileNav).getAllByRole('link')
    expect(links.map((l) => l.textContent)).toEqual([
      'Funds',
      'UpDown',
      'Sentinel',
      'Arbitrage',
      'Notifications',
      'Backups',
      'AI Providers',
      'Gateway',
      'Visual Showcase',
    ])
  })
})

describe('Overview header actions and Presets back navigation', () => {
  it('renders Presets and + Add Fund in Overview header actions with no bare inline links', () => {
    render(
      <BrowserRouter>
        <Overview funds={[]} fundsLoaded onAddFund={vi.fn()} refreshFunds={vi.fn()} />
      </BrowserRouter>,
    )

    const heading = screen.getByRole('heading', { level: 1, name: 'Funds' })
    const header = heading.closest('header')
    const presetsLink = within(header).getByRole('link', { name: 'Presets' })
    expect(presetsLink.getAttribute('href')).toBe('/presets')
    expect(within(header).getByRole('button', { name: '+ Add Fund' })).toBeTruthy()

    expect(screen.queryByText('Global Aggressiveness Presets')).toBeNull()
    expect(screen.queryByText('Celestial visualization showcase')).toBeNull()
  })

  it('renders Back to Funds link on AggressivenessPresets that navigates to /', async () => {
    window.history.replaceState({}, '', '/presets')
    mockApi(['GET /api/presets/aggressiveness'], () => Promise.resolve(jsonReply({ presets: {} })))

    renderWithToasts(
      <BrowserRouter>
        <AggressivenessPresets />
      </BrowserRouter>,
    )

    const backLink = screen.getByRole('link', { name: 'Back to Funds' })
    expect(backLink.getAttribute('href')).toBe('/')
    fireEvent.click(backLink)
    expect(window.location.pathname).toBe('/')
  })

  it('supports optional backTo/backLabel in PageHeader', () => {
    render(
      <BrowserRouter>
        <PageHeader title="Details" backTo="/funds" backLabel="Back to list" />
      </BrowserRouter>,
    )
    const link = screen.getByRole('link', { name: 'Back to list' })
    expect(link.getAttribute('href')).toBe('/funds')
  })
})
