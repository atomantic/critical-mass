import React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import AggressivenessPresets from '../src/components/AggressivenessPresets'
import { PRESET_FIELDS } from '../../shared/regime-fields.mjs'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const FULL_PRESETS = Object.fromEntries(
  ['conservative', 'moderate', 'aggressive', 'maximum'].map(level => [
    level,
    Object.fromEntries(PRESET_FIELDS.map(field => [field.key, field.preset[level]])),
  ]),
)

const SAMPLE_FUNDS = [
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'BTC-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'conservative',
    aggressivenessAutoFollow: false,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'ETH-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'moderate',
    aggressivenessAutoFollow: true,
  },
  {
    name: 'gemini',
    exchange: 'gemini',
    pair: 'SOL-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'moderate',
    aggressivenessAutoFollow: false,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'LINK-USDC',
    dryRun: true,
    regimeRunning: false,
    aggressivenessLevel: 'moderate',
    aggressivenessAutoFollow: false,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'AVAX-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'aggressive',
    aggressivenessAutoFollow: true,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'DOGE-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: null,
    aggressivenessAutoFollow: false,
  },
]

const originalMatchMedia = window.matchMedia

afterEach(() => {
  window.matchMedia = originalMatchMedia
})

describe('AggressivenessPresets fleet impact and side-by-side matrix', () => {
  it('renders all four tiers and all 10 PRESET_FIELDS side by side with fleet impact headers and config links', async () => {
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    await screen.findByLabelText('Aggressive Entry Offset (bps)')

    // All 10 preset fields are visible immediately without expanding accordions.
    for (const field of PRESET_FIELDS) {
      expect(screen.getByText(field.label)).toBeTruthy()
      for (const tierLabel of ['Conservative', 'Moderate', 'Aggressive', 'Maximum']) {
        expect(screen.getByLabelText(`${tierLabel} ${field.label}`)).toBeTruthy()
      }
    }

    // Per-tier fleet impact counts and fund chips
    const conservativeHeader = within(container.querySelector('[data-tier-header="conservative"]'))
    expect(conservativeHeader.getByText('1 fund · 1 running')).toBeTruthy()
    const btcLink = conservativeHeader.getByRole('link', { name: 'BTC-USDC (Live)' })
    expect(btcLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/config')

    const moderateHeader = within(container.querySelector('[data-tier-header="moderate"]'))
    expect(moderateHeader.getByText('3 funds · 2 running · 1 auto-follow')).toBeTruthy()
    expect(moderateHeader.getByRole('link', { name: 'ETH-USDC (Auto-follow)' }).getAttribute('href')).toBe('/coinbase/ETH-USDC/config')
    expect(moderateHeader.getByRole('link', { name: 'SOL-USDC (Live)' }).getAttribute('href')).toBe('/gemini/SOL-USDC/config')
    expect(moderateHeader.queryByRole('link', { name: 'LINK-USDC (Stopped)' })).toBeNull()

    // Expandable fund chips when more than 2 funds match a tier
    fireEvent.click(moderateHeader.getByRole('button', { name: '+1 more' }))
    expect(moderateHeader.getByRole('link', { name: 'LINK-USDC (Stopped)' }).getAttribute('href')).toBe('/coinbase/LINK-USDC/config')
    fireEvent.click(moderateHeader.getByRole('button', { name: 'Show less' }))
    expect(moderateHeader.queryByRole('link', { name: 'LINK-USDC (Stopped)' })).toBeNull()

    const aggressiveHeader = within(container.querySelector('[data-tier-header="aggressive"]'))
    expect(aggressiveHeader.getByText('1 fund · 1 running · 1 auto-follow')).toBeTruthy()
    expect(aggressiveHeader.getByRole('link', { name: 'AVAX-USDC (Auto-follow)' }).getAttribute('href')).toBe('/coinbase/AVAX-USDC/config')

    const maximumHeader = within(container.querySelector('[data-tier-header="maximum"]'))
    expect(maximumHeader.getByText('0 funds')).toBeTruthy()
  })

  it('highlights modified cells inline, shows saved baselines, supports per-tier reset, and expands SaveBar diff with fleet blast radius', async () => {
    const refreshFunds = vi.fn()
    mockApi(
      ['GET /api/presets/aggressiveness', 'PUT /api/presets/aggressiveness'],
      async (url, options = {}) => {
        if (options.method === 'PUT') {
          return jsonReply({ presets: JSON.parse(options.body) })
        }
        return jsonReply({ presets: FULL_PRESETS })
      },
    )

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} refreshFunds={refreshFunds} />
      </BrowserRouter>,
    )

    const offsetInput = await screen.findByLabelText('Aggressive Entry Offset (bps)')
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBeNull()

    // Edit Aggressive Entry Offset (bps) from 12 to 10
    fireEvent.change(offsetInput, { target: { value: '10' } })

    const modifiedCell = container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]')
    expect(modifiedCell.getAttribute('data-modified')).toBe('true')
    expect(within(modifiedCell).getByText('was 12')).toBeTruthy()

    // StickySaveBar shows modified tier, field, and affected running/auto-follow funds
    const saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('status').textContent).toContain('1 tier changed (Aggressive: Entry Offset (bps))')
    expect(saveBar.getByRole('status').textContent).toContain('Affects 1 running fund (1 auto-follow: AVAX-USDC)')

    // Expandable diff summary inside SaveBar
    fireEvent.click(saveBar.getByRole('button', { name: 'View diff' }))
    const diffPanel = container.querySelector('[data-save-bar-diff]')
    expect(diffPanel).toBeTruthy()
    expect(diffPanel.textContent).toContain('Aggressive')
    expect(diffPanel.textContent).toContain('Entry Offset (bps)')
    expect(diffPanel.textContent).toContain('12 → 10')
    expect(diffPanel.textContent).toContain('AVAX-USDC')

    // Per-tier Reset restores Aggressive and hides StickySaveBar
    fireEvent.click(screen.getByRole('button', { name: 'Reset Aggressive tier' }))
    expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBeNull()
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('12')

    // Edit again and test Discard
    fireEvent.change(screen.getByLabelText('Aggressive Entry Offset (bps)'), { target: { value: '9' } })
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('12')

    // Edit again and Save Presets — updates baseline and refreshes funds
    fireEvent.change(screen.getByLabelText('Aggressive Entry Offset (bps)'), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Presets' }))

    await waitFor(() => {
      expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    })
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('10')
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBeNull()
    expect(refreshFunds).toHaveBeenCalledTimes(1)
  })

  it('shows graceful fallback copy when fund metadata is loading or unavailable while keeping presets editable', async () => {
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    const { rerender } = render(
      <AggressivenessPresets funds={[]} fundsLoaded={false} />,
    )

    await screen.findByLabelText('Conservative k Factor')
    expect(screen.getByText(/Loading fund usage… You can edit presets while fleet data loads/)).toBeTruthy()

    rerender(<AggressivenessPresets funds={[]} fundsLoaded={true} fundsError="Network offline" />)
    expect(screen.getByText(/Fund usage unavailable — you can still edit and save presets/)).toBeTruthy()

    // Editing still works without fund metadata
    fireEvent.change(screen.getByLabelText('Conservative k Factor'), { target: { value: '0.75' } })
    expect(screen.getByRole('button', { name: 'Save Presets' })).toBeTruthy()
  })

  it('renders a responsive single-tier segmented fallback on narrow viewports', async () => {
    window.matchMedia = vi.fn().mockImplementation((query) => ({
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    await screen.findByRole('tablist', { name: 'Aggressiveness tiers' })
    expect(container.querySelector('[data-preset-layout="mobile"]')).toBeTruthy()
    expect(container.querySelector('[data-preset-layout="desktop"]')).toBeNull()

    // Default active tab is Conservative
    expect(screen.getByRole('tab', { name: 'Conservative' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('1 fund · 1 running')).toBeTruthy()

    // Switch to Aggressive tab
    fireEvent.click(screen.getByRole('tab', { name: 'Aggressive' }))
    expect(screen.getByRole('tab', { name: 'Aggressive' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('1 fund · 1 running · 1 auto-follow')).toBeTruthy()

    // Edit Entry Offset (bps) in mobile panel
    fireEvent.change(screen.getByLabelText('Entry Offset (bps)'), { target: { value: '10' } })
    expect(screen.getByText('was 12')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save Presets' })).toBeTruthy()
  })
})
