import React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithToasts as render } from './renderWithToasts'
import StickySaveBar from '../src/components/ui/StickySaveBar'
import EntryModeCard from '../src/components/regime/EntryModeCard'
import ConfigurationSummary from '../src/components/regime/ConfigurationSummary'
import SignalBanner from '../src/components/updown/SignalBanner'
import { VolatilityClockCard } from '../src/components/config/RegimeConfigCards'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import LongTermBiasPanel from '../src/components/regime/LongTermBiasPanel'

vi.mock('../src/components/regime/RegimeHelp', () => ({ ConfigTooltip: () => null }))
vi.mock('../src/components/regime/LongTermBiasDetails', () => ({ default: () => null }))

describe('StickySaveBar', () => {
  it('renders nothing when clean and reveals a sticky bottom bar respecting alert banner height when dirty or saving', () => {
    const onSave = vi.fn()
    const onDiscard = vi.fn()
    const { container, rerender } = render(
      <StickySaveBar dirty={false} saving={false} onSave={onSave} onDiscard={onDiscard} saveLabel="Save Configuration" />,
    )

    expect(container.querySelector('[data-settings-save-bar]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save Configuration' })).toBeNull()

    rerender(
      <StickySaveBar dirty saving={false} onSave={onSave} onDiscard={onDiscard} saveLabel="Save Configuration" />,
    )

    const bar = container.querySelector('[data-settings-save-bar]')
    expect(bar).toBeTruthy()
    expect(bar.className).toContain('sticky')
    expect(bar.style.bottom).toBe('calc(1rem + var(--alert-banner-height, 0px))')
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save Configuration' })).toBeTruthy()

    rerender(
      <StickySaveBar dirty={false} saving onSave={onSave} onDiscard={onDiscard} saveLabel="Save Configuration" />,
    )

    expect(container.querySelector('[data-settings-save-bar]')).toBeTruthy()
    const saveBtn = screen.getByRole('button', { name: 'Save Configuration' })
    expect(saveBtn.getAttribute('aria-busy')).toBe('true')
  })
})

describe('LongTermBiasPanel immediate save hints and StatusBadge', () => {
  it('labels Apply Suggested and instant toggles as saving immediately and renders cache health through StatusBadge', () => {
    render(
      <LongTermBiasPanel
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        presets={{ conservative: { kFactor: 0.8 }, moderate: { kFactor: 0.65 } }}
        config={{ aggressiveness: 'moderate', kFactor: 0.65 }}
        aggressiveness={{
          active: true,
          used: 0.4,
          recommendation: { level: 'conservative', reason: 'Conservative: downtrend' },
        }}
        bias={{ cache: { health: 'full' } }}
        onConfigUpdate={vi.fn()}
        addToast={vi.fn()}
      />,
    )

    expect(screen.getAllByText('Saves immediately')).toHaveLength(2)
    const cacheBadge = screen.getByText('Full cache')
    expect(cacheBadge.className).toContain('inline-flex')
    expect(cacheBadge.className).toContain('border')
    expect(cacheBadge.className).toContain('forced-colors:border-[CanvasText]')
  })
})

describe('Audited status pills render through StatusBadge', () => {
  it('renders bordered StatusBadge primitives in EntryModeCard, ConfigurationSummary, SignalBanner, RegimeConfigCards, and AggressivenessControl', () => {
    const assertStatusBadge = (el) => {
      expect(el.tagName).toBe('SPAN')
      expect(el.className).toContain('inline-flex')
      expect(el.className).toContain('border')
      expect(el.className).toContain('forced-colors:border-[CanvasText]')
    }

    render(
      <>
        <EntryModeCard entryMode="ladder" ladderAutoSwitch />
        <ConfigurationSummary
          config={{
            dryRun: true,
            aggressiveness: 'moderate',
            aggressivenessAutoFollow: true,
            baseSizeUsdc: 50,
            sizeAutoManaged: true,
            kFactor: 0.6,
            entryOffsetBps: 15,
            minIntervalMs: 60000,
            maxIntervalMs: 3600000,
            tpMinPercent: 1,
            tpMaxPercent: 3,
            tpAutoManaged: true,
            cautionScale: 0.5,
            trendScale: 0.2,
            maxCycleBuys: 5,
            minBuyEnabled: true,
            minBuyUsdc: 100,
            minBuyIntervalMs: 3600000,
            entryMode: 'ladder',
          }}
          quoteCurrency="USDC"
          exchange="coinbase"
          pair="BTC-USDC"
        />
        <SignalBanner
          signal={{ direction: 'UP', confidence: 0.8 }}
          indicators={{
            flushSetup: { phase: 'active', entryPrice: 90000, targetPrice: 92000, stopPrice: 89000, flushLow: 89500 },
            compositeHold: { entryPrice: 90000, targetPrice: 93000 },
            trendGate: { open: false, reason: 'bearish' },
          }}
        />
        <VolatilityClockCard
          config={{ productId: 'BTC-USDC' }}
          regimeConfig={{ entryMode: 'ladder', minBuyEnabled: true }}
          quoteCurrency="USDC"
          handleChange={vi.fn()}
          handleRegimeChange={vi.fn()}
        />
        <AggressivenessControl
          config={{ aggressiveness: 'moderate', kFactor: 0.77 }}
          presets={{
            conservative: { kFactor: 0.8 },
            moderate: { kFactor: 0.65 },
            aggressive: { kFactor: 0.5 },
            maximum: { kFactor: 0.3 },
          }}
        />
      </>,
    )

    assertStatusBadge(screen.getByText('Dry-Run Enabled'))
    assertStatusBadge(screen.getByText('Auto-follow'))
    for (const autoBadge of screen.getAllByText('Auto')) {
      assertStatusBadge(autoBadge)
    }
    assertStatusBadge(screen.getByText('Paused'))
    assertStatusBadge(screen.getByText('Unproven'))
    assertStatusBadge(screen.getByText('No stop loss'))
    assertStatusBadge(screen.getByText('No new UP entries'))
    assertStatusBadge(screen.getByText('Paused in Ladder mode'))
    assertStatusBadge(screen.getByText('Custom'))

    // Clicking a preset stages immediately without an intermediate Stage button
    fireEvent.click(screen.getByRole('button', { name: 'Moderate' }))
    expect(screen.queryByRole('button', { name: 'Stage Moderate' })).toBeNull()
  })
})
