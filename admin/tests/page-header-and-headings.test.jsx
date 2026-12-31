import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import PageHeader from '../src/components/ui/PageHeader'
import { SectionCard } from '../src/components/ui/SectionCard'
import AggressivenessPresets from '../src/components/AggressivenessPresets'
import KeysConfig from '../src/components/KeysConfig'
import { VolatilityClockCard } from '../src/components/config/RegimeConfigCards'
import { renderWithToasts } from './renderWithToasts'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { deferred } from './fixtures/deferred'

afterEach(() => {
  cleanup()
  document.title = 'Critical Mass Admin'
})

describe('PageHeader document.title synchronization', () => {
  it('sets document.title from title and restores default on unmount', () => {
    const { unmount } = render(<PageHeader title="Telegram Notifications" />)
    expect(document.title).toBe('Telegram Notifications - Critical Mass Admin')
    expect(screen.getByRole('heading', { level: 1, name: 'Telegram Notifications' })).toBeTruthy()

    unmount()
    expect(document.title).toBe('Critical Mass Admin')
  })

  it('prefers documentTitle over title when provided and updates on prop change', () => {
    const { rerender } = render(
      <PageHeader title="Fund Dashboard" documentTitle="Fund Dashboard - coinbase/BTC-USDC" />,
    )
    expect(document.title).toBe('Fund Dashboard - coinbase/BTC-USDC - Critical Mass Admin')

    rerender(
      <PageHeader title="Transactions" documentTitle="Transactions - coinbase/ETH-USDC" />,
    )
    expect(document.title).toBe('Transactions - coinbase/ETH-USDC - Critical Mass Admin')
  })

  it('handles JSX title safely with and without documentTitle', () => {
    const { rerender } = render(<PageHeader title={<span>Gateway access</span>} />)
    expect(document.title).toBe('Critical Mass Admin')

    rerender(<PageHeader title={<span>Gateway access</span>} documentTitle="Gateway access" />)
    expect(document.title).toBe('Gateway access - Critical Mass Admin')
  })
})

describe('SectionCard heading levels', () => {
  it('defaults to h2 and preserves heading classes', () => {
    render(<SectionCard title="Volatility Clock"><p>Body</p></SectionCard>)
    const heading = screen.getByRole('heading', { level: 2, name: 'Volatility Clock' })
    expect(heading.tagName).toBe('H2')
    expect(heading.className).toBe('text-sm font-medium text-purple-400 mb-3')
  })

  it('supports h2, h3, and h4 via the as prop and falls back to h2 for unsupported values', () => {
    const { rerender } = render(<SectionCard as="h3" title="Nested Section"><p>Body</p></SectionCard>)
    expect(screen.getByRole('heading', { level: 3, name: 'Nested Section' }).tagName).toBe('H3')

    rerender(<SectionCard as="h4" title="Nested Card"><p>Body</p></SectionCard>)
    expect(screen.getByRole('heading', { level: 4, name: 'Nested Card' }).tagName).toBe('H4')

    rerender(<SectionCard as="h1" title="Invalid Level"><p>Body</p></SectionCard>)
    expect(screen.getByRole('heading', { level: 2, name: 'Invalid Level' }).tagName).toBe('H2')
  })

  it('keeps h3 headings in RegimeConfigCards under Bot Configuration', () => {
    render(
      <VolatilityClockCard
        config={{ productId: 'BTC-USDC' }}
        regimeConfig={{}}
        handleChange={() => {}}
        handleRegimeChange={() => {}}
        baseCurrency="BTC"
        quoteCurrency="USDC"
      />,
    )
    expect(screen.getByRole('heading', { level: 3, name: 'Volatility Clock' }).tagName).toBe('H3')
  })
})

describe('AggressivenessPresets heading hierarchy and title', () => {
  it('renders an h1 during loading and an h2 SectionCard once loaded', async () => {
    const pending = deferred()
    mockApi(['GET /api/presets/aggressiveness'], () => pending.promise)

    renderWithToasts(<AggressivenessPresets />)
    expect(screen.getByRole('heading', { level: 1, name: 'Aggressiveness Presets' })).toBeTruthy()
    expect(document.title).toBe('Aggressiveness Presets - Critical Mass Admin')

    pending.resolve(jsonReply({
      presets: {
        conservative: { kFactor: 0.8 },
        moderate: { kFactor: 1.0 },
        aggressive: { kFactor: 1.2 },
        maximum: { kFactor: 1.4 },
      },
    }))

    expect(await screen.findByText('These presets are shared across all regime funds.')).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 2, name: 'Global Aggressiveness Presets' })).toBeNull()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
  })

  it('keeps the h1 rendered when presets fail to load', async () => {
    mockApi(['GET /api/presets/aggressiveness'], () => Promise.resolve(jsonReply({ error: 'boom' }, 500)))

    renderWithToasts(<AggressivenessPresets />)
    expect(await screen.findByText(/Presets unavailable/)).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1, name: 'Aggressiveness Presets' })).toBeTruthy()
    expect(document.title).toBe('Aggressiveness Presets - Critical Mass Admin')
  })
})

describe('KeysConfig section heading', () => {
  it('renders the exchange API title as an h2 section heading during loading and after load without a duplicate h1', async () => {
    const pending = deferred()
    mockApi(['GET /api/gemini/keys'], () => pending.promise)

    renderWithToasts(<KeysConfig exchange="gemini" funds={[]} />)
    expect(screen.getByRole('heading', { level: 2, name: 'Gemini API' })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()

    pending.resolve(jsonReply({ configured: false, fields: {} }))
    await screen.findByText('Not configured')
    expect(screen.getByRole('heading', { level: 2, name: 'Gemini API' })).toBeTruthy()
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
  })
})
