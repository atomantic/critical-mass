import React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import AggressivenessPresets from '../src/components/AggressivenessPresets'
import { PRESET_FIELDS } from '../../shared/regime-fields.mjs'
import { formatRegimeFieldHint } from '../src/utils/regimeFieldHint.mjs'
import { validatePresetMatrix } from '../src/utils/presetMatrix.mjs'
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

  it('displays formatted hints and numeric bounds in desktop row headers without repeating them in cells', async () => {
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    await screen.findByLabelText('Moderate k Factor')

    const table = screen.getByRole('table', { name: 'Global aggressiveness presets' })
    const rowHeaders = Array.from(table.querySelectorAll('tbody th[scope="row"]'))
    expect(rowHeaders).toHaveLength(PRESET_FIELDS.length)

    for (const field of PRESET_FIELDS) {
      const expectedHint = formatRegimeFieldHint(field)
      expect(expectedHint.length).toBeGreaterThan(0)
      expect(expectedHint).not.toMatch(/\{\w+\}/)

      // Hint appears exactly once (in the row header, never duplicated in the 4 tier cells)
      const matches = screen.getAllByText(expectedHint)
      expect(matches).toHaveLength(1)
      expect(matches[0].closest('th[scope="row"]')).toBeTruthy()
      expect(matches[0].closest('[data-preset-cell]')).toBeNull()
    }

    // Verify Merge Proximity Scale token interpolation specifically
    expect(
      screen.getByText('How aggressively bodies merge (0.25=conservative, 1=default, 3=aggressive).'),
    ).toBeTruthy()

    // Desktop inputs reference their row header hint via aria-describedby
    const kFactorInput = screen.getByLabelText('Moderate k Factor')
    expect(kFactorInput.getAttribute('aria-describedby')).toContain('preset-hint-kFactor')
    expect(container.querySelector('[data-preset-cell="moderate.kFactor"] [id$="-hint"]')).toBeNull()
  })

  it('disables Save Presets and shows total validation error count when any tier has invalid values', async () => {
    const putPayloads = []
    mockApi(
      ['GET /api/presets/aggressiveness', 'PUT /api/presets/aggressiveness'],
      async (url, options = {}) => {
        if (options.method === 'PUT') {
          putPayloads.push(JSON.parse(options.body))
          return jsonReply({ presets: FULL_PRESETS })
        }
        return jsonReply({ presets: FULL_PRESETS })
      },
    )

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    const moderateK = await screen.findByLabelText('Moderate k Factor')

    // Invalid value: kFactor has exclusiveMin: true at 0
    fireEvent.change(moderateK, { target: { value: '0' } })

    const saveBar = within(container.querySelector('[data-settings-save-bar]'))
    const saveButton = saveBar.getByRole('button', { name: 'Save Presets' })
    expect(saveButton.disabled).toBe(true)
    expect(saveBar.getByText('Fix 1 validation error to save')).toBeTruthy()

    // Adding a second invalid cell across another tier increments the total count
    fireEvent.change(screen.getByLabelText('Aggressive Caution Scale'), { target: { value: '15' } })
    expect(saveBar.getByText('Fix 2 validation errors to save')).toBeTruthy()
    expect(saveButton.disabled).toBe(true)

    fireEvent.click(saveButton)
    expect(putPayloads).toHaveLength(0)

    // Fixing both invalid cells to valid modified values re-enables Save Presets
    fireEvent.change(moderateK, { target: { value: '0.7' } })
    expect(saveBar.getByText('Fix 1 validation error to save')).toBeTruthy()
    expect(saveButton.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('Aggressive Caution Scale'), { target: { value: '0.75' } })
    expect(saveBar.queryByText(/Fix .* validation error/)).toBeNull()
    expect(saveButton.disabled).toBe(false)
  })

  it('renders mobile hints under inputs, preserves error count badges on inactive tabs, and re-enables Save after fix or reset', async () => {
    useNarrowViewport()
    mockApi(['GET /api/presets/aggressiveness'], async () => jsonReply({ presets: FULL_PRESETS }))

    const { container } = render(
      <BrowserRouter>
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    await screen.findByRole('tablist', { name: 'Aggressiveness tiers' })

    // All 10 formatted hints render beneath mobile inputs
    for (const field of PRESET_FIELDS) {
      const expectedHint = formatRegimeFieldHint(field)
      const cell = container.querySelector(`[data-preset-cell="conservative.${field.key}"]`)
      expect(within(cell).getByText(expectedHint)).toBeTruthy()
    }

    // Enter invalid kFactor (0) on Conservative, plus valid edit on Moderate
    fireEvent.change(screen.getByLabelText('k Factor'), { target: { value: '0' } })

    const saveBar = within(container.querySelector('[data-settings-save-bar]'))
    expect(saveBar.getByRole('button', { name: 'Save Presets' }).disabled).toBe(true)
    expect(saveBar.getByText('Fix 1 validation error to save')).toBeTruthy()

    // Switch away to Moderate — Conservative tab keeps its red error count badge (ahead of Unsaved)
    fireEvent.click(screen.getByRole('tab', { name: 'Moderate' }))
    const conservativeTab = screen.getByRole('tab', { name: /Conservative/ })
    const errorBadge = within(conservativeTab).getByLabelText('1 validation error')
    expect(errorBadge.textContent).toBe('1')
    expect(errorBadge.className).toContain('bg-red-900/60')
    expect(within(conservativeTab).queryByText('Unsaved')).toBeNull()

    // Save Presets remains disabled even though the active Moderate tab has no errors
    expect(saveBar.getByRole('button', { name: 'Save Presets' }).disabled).toBe(true)
    expect(saveBar.getByText('Fix 1 validation error to save')).toBeTruthy()

    // Make a valid edit on Moderate (gets amber Unsaved badge while Conservative stays red)
    fireEvent.change(screen.getByLabelText('Entry Offset (bps)'), { target: { value: '15' } })
    expect(screen.getByRole('tab', { name: /^Moderate\s*Unsaved$/ })).toBeTruthy()
    expect(saveBar.getByRole('button', { name: 'Save Presets' }).disabled).toBe(true)

    // Switch back to Conservative and reset the invalid tier — error badge clears and Save Presets re-enables for Moderate's dirty edit
    fireEvent.click(conservativeTab)
    fireEvent.click(screen.getByRole('button', { name: 'Reset Conservative tier' }))

    const clearedTab = screen.getByRole('tab', { name: 'Conservative' })
    expect(within(clearedTab).queryByLabelText(/validation error/)).toBeNull()
    expect(saveBar.queryByText(/Fix .* validation error/)).toBeNull()
    expect(saveBar.getByRole('button', { name: 'Save Presets' }).disabled).toBe(false)
  })

  it('blocks saving and counts per-tier errors when Min Interval exceeds Max Interval', async () => {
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
        <AggressivenessPresets funds={SAMPLE_FUNDS} fundsLoaded={true} />
      </BrowserRouter>,
    )

    // Moderate defaults: minIntervalMs = 120000 (2 min), maxIntervalMs = 3600000 (60 min)
    const moderateMax = await screen.findByLabelText('Moderate Max Interval')
    // Lower Max Interval to 1 min (individually valid, but < 2 min Min Interval)
    fireEvent.change(moderateMax, { target: { value: '1' } })

    const moderateMinCell = container.querySelector('[data-preset-cell="moderate.minIntervalMs"]')
    expect(within(moderateMinCell).getByText('Min Interval must not exceed Max Interval.')).toBeTruthy()

    const saveBar = within(container.querySelector('[data-settings-save-bar]'))
    const saveButton = saveBar.getByRole('button', { name: 'Save Presets' })
    expect(saveButton.disabled).toBe(true)
    expect(saveBar.getByText('Fix 1 validation error to save')).toBeTruthy()

    fireEvent.click(saveButton)
    expect(putPayloads).toHaveLength(0)

    // Invert Aggressive as well (defaults: min = 90 s, max = 40 min -> set min to 3000 s = 50 min)
    const aggressiveMin = screen.getByLabelText('Aggressive Min Interval')
    fireEvent.change(aggressiveMin, { target: { value: '3000' } })
    expect(saveBar.getByText('Fix 2 validation errors to save')).toBeTruthy()
    expect(saveButton.disabled).toBe(true)

    // Equal values (Moderate Max Interval = 2 min === Min Interval 2 min) are valid
    fireEvent.change(moderateMax, { target: { value: '2' } })
    expect(within(moderateMinCell).queryByText('Min Interval must not exceed Max Interval.')).toBeNull()
    expect(saveBar.getByText('Fix 1 validation error to save')).toBeTruthy()
    expect(saveButton.disabled).toBe(true)

    // Fix Aggressive Min Interval to 120 s (2 min <= 40 min) -> Save Presets re-enables and submits
    fireEvent.change(aggressiveMin, { target: { value: '120' } })
    expect(saveBar.queryByText(/Fix .* validation error/)).toBeNull()
    expect(saveButton.disabled).toBe(false)

    fireEvent.click(saveButton)
    await waitFor(() => {
      expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    })
    expect(putPayloads).toEqual([{
      moderate: { maxIntervalMs: 120_000 },
      aggressive: { minIntervalMs: 120_000 },
    }])
  })
})

describe('validatePresetMatrix and formatRegimeFieldHint', () => {
  it('validates all tiers and all 10 PRESET_FIELDS cleanly', () => {
    const clean = validatePresetMatrix(FULL_PRESETS, PRESET_FIELDS, ['conservative', 'moderate', 'aggressive', 'maximum'])
    expect(clean.hasErrors).toBe(false)
    expect(clean.totalErrors).toBe(0)
    expect(clean.errorCountByTier).toEqual({ conservative: 0, moderate: 0, aggressive: 0, maximum: 0 })

    const broken = {
      ...FULL_PRESETS,
      conservative: { ...FULL_PRESETS.conservative, kFactor: 0, minIntervalMs: 500 },
      maximum: { ...FULL_PRESETS.maximum, mergeProximityScale: 5 },
    }
    const result = validatePresetMatrix(broken, PRESET_FIELDS, ['conservative', 'moderate', 'aggressive', 'maximum'])
    expect(result.hasErrors).toBe(true)
    expect(result.totalErrors).toBe(3)
    expect(result.errorCountByTier).toEqual({ conservative: 2, moderate: 0, aggressive: 0, maximum: 1 })
    expect(result.errorsByTier.conservative.kFactor).toContain('greater than 0')
    expect(result.errorsByTier.conservative.minIntervalMs).toContain('1 s')
    expect(result.errorsByTier.maximum.mergeProximityScale).toContain('0.25')
  })

  it('enforces per-tier Min Interval <= Max Interval without double-counting bound errors', () => {
    const inverted = {
      ...FULL_PRESETS,
      moderate: { ...FULL_PRESETS.moderate, minIntervalMs: 100_000, maxIntervalMs: 90_000 },
      aggressive: { ...FULL_PRESETS.aggressive, minIntervalMs: 90_000, maxIntervalMs: 90_000 },
    }
    const result = validatePresetMatrix(inverted, PRESET_FIELDS, ['conservative', 'moderate', 'aggressive', 'maximum'])
    expect(result.hasErrors).toBe(true)
    expect(result.totalErrors).toBe(1)
    expect(result.errorCountByTier).toEqual({ conservative: 0, moderate: 1, aggressive: 0, maximum: 0 })
    expect(result.errorsByTier.moderate.minIntervalMs).toBe('Min Interval must not exceed Max Interval.')
    expect(result.errorsByTier.moderate.maxIntervalMs).toBeUndefined()
    expect(result.errorsByTier.aggressive).toEqual({})

    // When an individual bound error already exists on either field, preserve it without adding an ordering error
    const outOfBounds = {
      ...FULL_PRESETS,
      moderate: { ...FULL_PRESETS.moderate, minIntervalMs: 100_000, maxIntervalMs: 500 },
    }
    const boundResult = validatePresetMatrix(outOfBounds, PRESET_FIELDS, ['moderate'])
    expect(boundResult.totalErrors).toBe(1)
    expect(boundResult.errorCountByTier).toEqual({ moderate: 1 })
    expect(boundResult.errorsByTier.moderate.maxIntervalMs).toContain('1 s')
    expect(boundResult.errorsByTier.moderate.minIntervalMs).toBeUndefined()
  })

  it('handles null or missing drafts and partial tier snapshots safely', () => {
    const result = validatePresetMatrix(null, PRESET_FIELDS, ['conservative', 'moderate'])
    expect(result).toEqual({
      errorsByTier: { conservative: {}, moderate: {} },
      errorCountByTier: { conservative: 0, moderate: 0 },
      totalErrors: 0,
      hasErrors: false,
    })

    const partial = validatePresetMatrix(
      { conservative: { kFactor: 0.8 }, moderate: { kFactor: 0 } },
      PRESET_FIELDS,
      ['conservative', 'moderate'],
    )
    expect(partial.hasErrors).toBe(true)
    expect(partial.totalErrors).toBe(1)
    expect(partial.errorCountByTier).toEqual({ conservative: 0, moderate: 1 })
    expect(partial.errorsByTier.moderate.kFactor).toContain('greater than 0')
  })
})
