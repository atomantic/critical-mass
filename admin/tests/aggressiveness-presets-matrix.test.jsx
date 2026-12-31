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
    aggressivenessAutoFollowEligible: false,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'ETH-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'moderate',
    aggressivenessAutoFollow: true,
    aggressivenessAutoFollowEligible: true,
  },
  {
    name: 'gemini',
    exchange: 'gemini',
    pair: 'SOL-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'moderate',
    aggressivenessAutoFollow: false,
    aggressivenessAutoFollowEligible: false,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'LINK-USDC',
    dryRun: true,
    regimeRunning: false,
    aggressivenessLevel: 'moderate',
    aggressivenessAutoFollow: true,
    aggressivenessAutoFollowEligible: true,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'AVAX-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: 'aggressive',
    aggressivenessAutoFollow: true,
    aggressivenessAutoFollowEligible: true,
  },
  {
    name: 'coinbase',
    exchange: 'coinbase',
    pair: 'DOGE-USDC',
    dryRun: false,
    regimeRunning: true,
    aggressivenessLevel: null,
    aggressivenessAutoFollow: false,
    aggressivenessAutoFollowEligible: false,
  },
]

const mergePresetPatch = (base, patch) => {
  const next = { ...base }
  for (const [level, fields] of Object.entries(patch || {})) {
    next[level] = { ...(base[level] || {}), ...fields }
  }
  return next
}

const originalMatchMedia = window.matchMedia

const useNarrowViewport = () => {
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: query.includes('max-width'),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
}

const firstTierInput = (container, tier) =>
  container.querySelector(`[data-preset-cell="${tier}.${PRESET_FIELDS[0].key}"] input`)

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

    const region = screen.getByRole('region', { name: 'Global aggressiveness presets' })
    expect(region.getAttribute('data-preset-layout')).toBe('desktop')
    expect(region.getAttribute('tabindex')).toBe('0')
    const table = within(region).getByRole('table', { name: 'Global aggressiveness presets' })
    expect(table.querySelector('caption')).toBeTruthy()
    expect(table.className).toContain('table-fixed')
    expect(table.className).not.toContain('min-w-[880px]')
    expect(table.querySelectorAll('colgroup col')).toHaveLength(5)
    expect(screen.getByLabelText('Maximum Min Interval unit').className).toContain('shrink-0')

    // All 10 preset fields are visible immediately without expanding accordions.
    for (const field of PRESET_FIELDS) {
      expect(screen.getByText(field.label)).toBeTruthy()
      for (const tierLabel of ['Conservative', 'Moderate', 'Aggressive', 'Maximum']) {
        expect(screen.getByLabelText(`${tierLabel} ${field.label}`)).toBeTruthy()
      }
    }

    // Per-tier fleet impact counts separate running auto-follow, stopped auto-follow, and manual funds
    const conservativeHeader = within(container.querySelector('[data-tier-header="conservative"]'))
    expect(conservativeHeader.getByText('1 manual')).toBeTruthy()
    const btcLink = conservativeHeader.getByRole('link', { name: 'BTC-USDC (Manual)' })
    expect(btcLink.getAttribute('href')).toBe('/coinbase/BTC-USDC/config')

    const moderateHeader = within(container.querySelector('[data-tier-header="moderate"]'))
    expect(moderateHeader.getByText('1 auto-follow eligible · 1 stopped auto-follow · 1 manual')).toBeTruthy()
    expect(moderateHeader.getByRole('link', { name: 'ETH-USDC (Auto-follow, eligible)' }).getAttribute('href')).toBe('/coinbase/ETH-USDC/config')
    expect(moderateHeader.getByRole('link', { name: 'LINK-USDC (Auto-follow, stopped)' }).getAttribute('href')).toBe('/coinbase/LINK-USDC/config')
    expect(moderateHeader.queryByRole('link', { name: 'SOL-USDC (Manual)' })).toBeNull()

    // Expandable fund chips when more than 2 funds match a tier
    fireEvent.click(moderateHeader.getByRole('button', { name: '+1 more' }))
    expect(moderateHeader.getByRole('link', { name: 'SOL-USDC (Manual)' }).getAttribute('href')).toBe('/gemini/SOL-USDC/config')
    fireEvent.click(moderateHeader.getByRole('button', { name: 'Show less' }))
    expect(moderateHeader.queryByRole('link', { name: 'SOL-USDC (Manual)' })).toBeNull()

    const aggressiveHeader = within(container.querySelector('[data-tier-header="aggressive"]'))
    expect(aggressiveHeader.getByText('1 auto-follow eligible')).toBeTruthy()
    expect(aggressiveHeader.getByRole('link', { name: 'AVAX-USDC (Auto-follow, eligible)' }).getAttribute('href')).toBe('/coinbase/AVAX-USDC/config')

    const maximumHeader = within(container.querySelector('[data-tier-header="maximum"]'))
    expect(maximumHeader.getByText('0 funds')).toBeTruthy()
  })

  it('highlights modified cells inline, shows saved baselines, supports per-tier reset, and expands SaveBar diff with fleet blast radius', async () => {
    const refreshFunds = vi.fn()
    const putPayloads = []
    mockApi(
      ['GET /api/presets/aggressiveness', 'PUT /api/presets/aggressiveness'],
      async (url, options = {}) => {
        if (options.method === 'PUT') {
          const body = JSON.parse(options.body)
          putPayloads.push(body)
          return jsonReply({ presets: mergePresetPatch(FULL_PRESETS, body) })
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

    // StickySaveBar shows modified tier, field, and qualified potential auto-follow impact
    const saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('status').textContent).toContain('1 tier changed (Aggressive: Entry Offset (bps))')
    expect(saveBar.getByRole('status').textContent).toContain('May affect 1 configured auto-follow fund (AVAX-USDC)')

    // Expandable diff summary inside SaveBar
    fireEvent.click(saveBar.getByRole('button', { name: 'View diff' }))
    const diffPanel = container.querySelector('[data-save-bar-diff]')
    expect(diffPanel).toBeTruthy()
    expect(diffPanel.textContent).toContain('Aggressive')
    expect(diffPanel.textContent).toContain('Entry Offset (bps)')
    expect(diffPanel.textContent).toContain('12 → 10')
    expect(diffPanel.textContent).toContain('Configured auto-follow (applies if running & eligible): AVAX-USDC')

    // Per-tier Reset restores Aggressive and hides StickySaveBar
    const reset = screen.getByRole('button', { name: 'Reset Aggressive tier' })
    reset.focus()
    fireEvent.click(reset)
    expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    expect(document.activeElement).toBe(firstTierInput(container, 'aggressive'))
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBeNull()
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('12')

    // Edit again and test Discard
    fireEvent.change(screen.getByLabelText('Aggressive Entry Offset (bps)'), { target: { value: '9' } })
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('12')

    // Edit again and Save Presets — sends field-level patch only, updates baseline, and refreshes funds
    fireEvent.change(screen.getByLabelText('Aggressive Entry Offset (bps)'), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Presets' }))

    await waitFor(() => {
      expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    })
    expect(putPayloads).toEqual([{ aggressive: { entryOffsetBps: 10 } }])
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('10')
    expect(container.querySelector('[data-preset-cell="aggressive.entryOffsetBps"]').getAttribute('data-modified')).toBeNull()
    expect(refreshFunds).toHaveBeenCalledTimes(1)
  })

  it('distinguishes manual non-followers, inactive controllers, and stopped auto-follow funds from eligible auto-follow funds', async () => {
    const funds = [
      {
        name: 'coinbase',
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        dryRun: false,
        regimeRunning: true,
        aggressivenessLevel: 'conservative',
        aggressivenessAutoFollow: false,
        aggressivenessAutoFollowEligible: false,
      },
      {
        name: 'coinbase',
        exchange: 'coinbase',
        pair: 'LINK-USDC',
        dryRun: false,
        regimeRunning: false,
        aggressivenessLevel: 'maximum',
        aggressivenessAutoFollow: true,
        aggressivenessAutoFollowEligible: true,
      },
      {
        name: 'coinbase',
        exchange: 'coinbase',
        pair: 'XRP-USDC',
        dryRun: false,
        regimeRunning: true,
        aggressivenessLevel: 'aggressive',
        aggressivenessAutoFollow: true,
        // Macro Regime or Long-Term Bias off -> controller refreshOnce returns early
        aggressivenessAutoFollowEligible: false,
      },
      {
        name: 'coinbase',
        exchange: 'coinbase',
        pair: 'ETH-USDC',
        dryRun: false,
        regimeRunning: true,
        aggressivenessLevel: 'moderate',
        aggressivenessAutoFollow: true,
        aggressivenessAutoFollowEligible: true,
      },
      {
        name: 'gemini',
        exchange: 'gemini',
        pair: 'SOL-USDC',
        dryRun: false,
        regimeRunning: true,
        aggressivenessLevel: 'moderate',
        aggressivenessAutoFollow: false,
        aggressivenessAutoFollowEligible: false,
      },
      {
        name: 'coinbase',
        exchange: 'coinbase',
        pair: 'ADA-USDC',
        dryRun: false,
        regimeRunning: false,
        aggressivenessLevel: 'moderate',
        aggressivenessAutoFollow: true,
        aggressivenessAutoFollowEligible: true,
      },
    ]
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={funds} fundsLoaded={true} />
      </BrowserRouter>,
    )

    // 1. Editing a tier with only a running manual non-follower reports 0 eligible
    fireEvent.change(await screen.findByLabelText('Conservative k Factor'), { target: { value: '0.75' } })
    let saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('status').textContent).toContain('0 eligible auto-follow funds (1 manual unchanged)')
    fireEvent.click(saveBar.getByRole('button', { name: 'View diff' }))
    expect(container.querySelector('[data-save-bar-diff]').textContent).toContain('Manual matching (unchanged by preset save): BTC-USDC')

    // 2. Editing a tier with only a running auto-follow fund whose controller is inactive (e.g. macroEnabled=false)
    //    reports 0 eligible auto-follow funds and never claims it will reapply
    fireEvent.click(screen.getByRole('button', { name: 'Reset Conservative tier' }))
    const aggressiveHeader = within(container.querySelector('[data-tier-header="aggressive"]'))
    expect(aggressiveHeader.getByText('1 inactive auto-follow')).toBeTruthy()
    expect(aggressiveHeader.getByRole('link', { name: 'XRP-USDC (Auto-follow, inactive)' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Aggressive k Factor'), { target: { value: '0.55' } })
    saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('status').textContent).toContain('0 eligible auto-follow funds (1 inactive auto-follow)')
    fireEvent.click(saveBar.getByRole('button', { name: 'View diff' }))
    expect(container.querySelector('[data-save-bar-diff]').textContent).toContain('Inactive auto-follow (Macro Regime or Long-Term Bias off): XRP-USDC')

    // 3. Reset aggressive, then edit Maximum (only a stopped eligible auto-follow fund)
    fireEvent.click(screen.getByRole('button', { name: 'Reset Aggressive tier' }))
    fireEvent.change(screen.getByLabelText('Maximum k Factor'), { target: { value: '0.35' } })
    saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('status').textContent).toContain('0 eligible auto-follow funds (1 stopped auto-follow)')
    fireEvent.click(saveBar.getByRole('button', { name: 'View diff' }))
    expect(container.querySelector('[data-save-bar-diff]').textContent).toContain('Stopped auto-follow (applies when started if eligible): LINK-USDC')

    // 4. Reset maximum, then edit Moderate (mix of eligible auto-follow, stopped auto-follow, and manual)
    fireEvent.click(screen.getByRole('button', { name: 'Reset Maximum tier' }))
    fireEvent.change(screen.getByLabelText('Moderate k Factor'), { target: { value: '0.6' } })
    saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('status').textContent).toContain('May affect 1 configured auto-follow fund (ETH-USDC) · 1 stopped auto-follow · 1 manual unchanged')
  })

  it('sends only changed tier/fields on PUT and preserves concurrent server edits to untouched fields', async () => {
    const putPayloads = []
    mockApi(
      ['GET /api/presets/aggressiveness', 'PUT /api/presets/aggressiveness'],
      async (url, options = {}) => {
        if (options.method === 'PUT') {
          const patch = JSON.parse(options.body)
          putPayloads.push(patch)
          // Simulate a concurrent edit made in another tab to moderate.kFactor
          const serverState = mergePresetPatch(FULL_PRESETS, { moderate: { kFactor: 0.72 } })
          return jsonReply({ presets: mergePresetPatch(serverState, patch) })
        }
        return jsonReply({ presets: FULL_PRESETS })
      },
    )

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    fireEvent.change(await screen.findByLabelText('Aggressive Entry Offset (bps)'), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Presets' }))

    await waitFor(() => {
      expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    })

    // Only the edited field was sent — untouched tiers and fields were not sent
    expect(putPayloads).toEqual([{ aggressive: { entryOffsetBps: 10 } }])
    // Concurrent server edit on Moderate is adopted cleanly instead of being overwritten
    expect(screen.getByLabelText('Moderate k Factor').value).toBe('0.72')
    expect(screen.getByLabelText('Aggressive Entry Offset (bps)').value).toBe('10')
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
    useNarrowViewport()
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
    expect(screen.getByText('1 manual')).toBeTruthy()

    // Switch to Aggressive tab
    fireEvent.click(screen.getByRole('tab', { name: 'Aggressive' }))
    expect(screen.getByRole('tab', { name: 'Aggressive' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('1 auto-follow eligible')).toBeTruthy()

    // Edit Entry Offset (bps) in mobile panel
    fireEvent.change(screen.getByLabelText('Entry Offset (bps)'), { target: { value: '10' } })
    expect(screen.getByText('was 12')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save Presets' })).toBeTruthy()

    // The dirty badge is plain text: no tier name repeated, no labelled span
    const dirtyTab = screen.getByRole('tab', { name: /^Aggressive\s*Unsaved$/ })
    expect(dirtyTab.querySelector('[aria-label]')).toBeNull()

    // Reset moves focus to the remounted first input of the tier
    const reset = screen.getByRole('button', { name: 'Reset Aggressive tier' })
    reset.focus()
    fireEvent.click(reset)
    expect(document.activeElement).toBe(firstTierInput(container, 'aggressive'))
    expect(screen.getByRole('tab', { name: 'Aggressive' })).toBeTruthy()
  })

  it('links narrow tier tabs to panels and switches them from the keyboard', async () => {
    useNarrowViewport()
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    render(<AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />)
    await screen.findByRole('tablist', { name: 'Aggressiveness tiers' })

    const expectSelected = (selected) => {
      for (const tab of screen.getAllByRole('tab')) {
        const isSelected = tab.textContent === selected
        expect(tab.getAttribute('aria-selected')).toBe(String(isSelected))
        expect(tab.tabIndex).toBe(isSelected ? 0 : -1)
        const panel = document.getElementById(tab.getAttribute('aria-controls'))
        expect(panel.getAttribute('role')).toBe('tabpanel')
        expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
        expect(panel.hidden).toBe(!isSelected)
      }
    }

    expectSelected('Conservative')
    for (const [key, next] of [
      ['ArrowRight', 'Moderate'],
      ['End', 'Maximum'],
      ['ArrowRight', 'Conservative'],
      ['ArrowLeft', 'Maximum'],
      ['Home', 'Conservative'],
    ]) {
      fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key })
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: next }))
      expectSelected(next)
    }
  })
})
