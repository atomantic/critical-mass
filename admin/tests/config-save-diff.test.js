import { describe, expect, it } from 'vitest'
import { buildConfigSaveSummary } from '../src/utils/configSaveDiff.mjs'

describe('buildConfigSaveSummary', () => {
  it('returns empty summary when clean or missing baseline/draft', () => {
    expect(buildConfigSaveSummary({ draft: null, baseline: null })).toEqual({
      diffItems: [],
      dirtyCards: new Set(),
      statusMessage: '',
      diffNote: '',
    })
    const base = { productId: 'BTC-USDC', regime: { kFactor: 0.65 } }
    expect(buildConfigSaveSummary({ draft: base, baseline: base })).toEqual({
      diffItems: [],
      dirtyCards: new Set(),
      statusMessage: '',
      diffNote: '',
    })
  })

  it('marks volatilityClock dirty when productId changes or is pending retry', () => {
    const baseline = { productId: 'BTC-USDC', regime: { kFactor: 0.65 } }
    const draft = { productId: 'ETH-USDC', regime: { kFactor: 0.65 } }
    const edited = buildConfigSaveSummary({ draft, baseline, baseCurrency: 'ETH', quoteCurrency: 'USDC' })

    expect(edited.dirtyCards).toEqual(new Set(['volatilityClock']))
    expect(edited.statusMessage).toBe('1 field changed in Core Strategy')
    expect(edited.diffItems).toEqual([
      { id: 'productId', group: 'Core Strategy', label: 'Product ID', before: 'BTC-USDC', after: 'ETH-USDC' },
    ])

    const retried = buildConfigSaveSummary({
      draft: baseline,
      baseline,
      unappliedPayload: { productId: 'ETH-USDC' },
      baseCurrency: 'BTC',
      quoteCurrency: 'USDC',
    })
    expect(retried.dirtyCards).toEqual(new Set(['volatilityClock']))
    expect(retried.diffItems).toEqual([
      { id: 'productId', group: 'Core Strategy', label: 'Product ID', before: 'BTC-USDC', after: 'BTC-USDC' },
    ])
  })

  it('builds single-tab diffItems with formatted numbers, durations, booleans, and selects', () => {
    const baseline = {
      productId: 'BTC-USDC',
      regime: {
        baseSizeUsdc: 50,
        minIntervalMs: 120000,
        minBuyEnabled: false,
        entryMode: 'reactive',
      },
    }
    const draft = {
      productId: 'BTC-USDC',
      regime: {
        baseSizeUsdc: 75,
        minIntervalMs: 90000,
        minBuyEnabled: true,
        entryMode: 'ladder',
      },
    }
    const summary = buildConfigSaveSummary({
      draft,
      baseline,
      baseCurrency: 'BTC',
      quoteCurrency: 'USDC',
    })

    expect(summary.statusMessage).toBe('4 fields changed in Core Strategy')
    expect(summary.dirtyCards).toEqual(new Set(['volatilityClock', 'entryModeLadder']))
    expect(summary.diffNote).toBe('Saved settings apply immediately to the running engine.')
    expect(summary.diffItems).toEqual([
      { id: 'regime.baseSizeUsdc', group: 'Core Strategy', label: 'Base Size (USDC)', before: '50', after: '75' },
      { id: 'regime.minIntervalMs', group: 'Core Strategy', label: 'Min Interval', before: '2m', after: '1m 30s' },
      { id: 'regime.minBuyEnabled', group: 'Core Strategy', label: 'Minimum Buy', before: 'Off', after: 'On' },
      {
        id: 'regime.entryMode',
        group: 'Core Strategy',
        label: 'Entry Mode',
        before: 'Reactive (single order)',
        after: 'Ladder (pre-positioned)',
      },
    ])
  })

  it('counts multiple affected tabs and warns before save when preset-level changes turn Auto-follow off', () => {
    const baseline = {
      productId: 'BTC-USDC',
      regime: {
        aggressiveness: 'conservative',
        aggressivenessAutoFollow: true,
        kFactor: 0.8,
        maxUsdcDeployed: 5000,
      },
    }
    const draft = {
      productId: 'BTC-USDC',
      regime: {
        aggressiveness: 'moderate',
        aggressivenessAutoFollow: true,
        kFactor: 0.65,
        maxUsdcDeployed: 7500,
      },
    }
    const summary = buildConfigSaveSummary({
      draft,
      baseline,
      baseCurrency: 'BTC',
      quoteCurrency: 'USDC',
    })

    expect(summary.statusMessage).toBe('3 fields changed across 2 tabs')
    expect(summary.dirtyCards).toEqual(new Set(['aggressiveness', 'volatilityClock', 'riskCaps']))
    expect(summary.diffNote).toBe(
      'Saved settings apply immediately to the running engine. Saving these preset-level changes will turn Auto-follow off.',
    )
    expect(summary.diffItems.map(item => `${item.group} · ${item.label}: ${item.before} → ${item.after}`)).toEqual([
      'Preset · Aggressiveness Level: Conservative → Moderate',
      'Core Strategy · k Factor: 0.8 → 0.65',
      'Risk & Safety · Max Deployed (USDC): 5000 → 7500',
    ])
  })

  it('does not warn when a preset edit stays within presetValueMatches (<0.01) tolerance, and warns at >=0.01', () => {
    const baseline = {
      productId: 'BTC-USDC',
      regime: { aggressivenessAutoFollow: true, kFactor: 0.65 },
    }
    const withinTolerance = buildConfigSaveSummary({
      draft: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: true, kFactor: 0.655 } },
      baseline,
      quoteCurrency: 'USDC',
    })
    expect(withinTolerance.diffItems).toEqual([
      { id: 'regime.kFactor', group: 'Core Strategy', label: 'k Factor', before: '0.65', after: '0.655' },
    ])
    expect(withinTolerance.diffNote).toBe('Saved settings apply immediately to the running engine.')

    const outsideTolerance = buildConfigSaveSummary({
      draft: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: true, kFactor: 0.66 } },
      baseline,
      quoteCurrency: 'USDC',
    })
    expect(outsideTolerance.diffNote).toBe(
      'Saved settings apply immediately to the running engine. Saving these preset-level changes will turn Auto-follow off.',
    )
  })

  it('does not describe explicit Auto-follow overrides as turning Auto-follow off', () => {
    // Enabling Auto-follow explicitly alongside a preset edit
    const explicitOn = buildConfigSaveSummary({
      baseline: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: false, kFactor: 0.8 } },
      draft: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: true, kFactor: 0.65 } },
      quoteCurrency: 'USDC',
    })
    expect(explicitOn.diffNote).toBe('Saved settings apply immediately to the running engine.')

    // Explicit aggressivenessAutoFollow: true carried in pending save (e.g. unapplied retry)
    const explicitOnRetry = buildConfigSaveSummary({
      baseline: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: true, kFactor: 0.8 } },
      draft: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: true, kFactor: 0.65 } },
      unappliedPayload: { regime: { aggressivenessAutoFollow: true, kFactor: 0.65 } },
      quoteCurrency: 'USDC',
    })
    expect(explicitOnRetry.diffNote).toBe('Saved settings apply immediately to the running engine.')

    // Explicitly turning Auto-follow off in the save itself
    const explicitOff = buildConfigSaveSummary({
      baseline: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: true, kFactor: 0.8 } },
      draft: { productId: 'BTC-USDC', regime: { aggressivenessAutoFollow: false, kFactor: 0.65 } },
      quoteCurrency: 'USDC',
    })
    expect(explicitOff.diffNote).toBe('Saved settings apply immediately to the running engine.')
  })

  it('does not add the Auto-follow warning when only non-level fields change', () => {
    const baseline = {
      productId: 'BTC-USDC',
      regime: { aggressivenessAutoFollow: true, maxUsdcDeployed: 5000 },
    }
    const draft = {
      productId: 'BTC-USDC',
      regime: { aggressivenessAutoFollow: true, maxUsdcDeployed: 6000 },
    }
    const summary = buildConfigSaveSummary({ draft, baseline, quoteCurrency: 'USDC' })
    expect(summary.statusMessage).toBe('1 field changed in Risk & Safety')
    expect(summary.diffNote).toBe('Saved settings apply immediately to the running engine.')
  })

  it('includes unapplied retry fields even when edited back to baseline', () => {
    const baseline = { productId: 'BTC-USDC', regime: { minOrderSizeUsdc: 5 } }
    const draft = { productId: 'BTC-USDC', regime: { minOrderSizeUsdc: 5 } }
    const summary = buildConfigSaveSummary({
      draft,
      baseline,
      unappliedPayload: { regime: { minOrderSizeUsdc: 12 } },
      quoteCurrency: 'USDC',
    })
    expect(summary.statusMessage).toBe('1 field changed in Core Strategy')
    expect(summary.dirtyCards).toEqual(new Set(['regimeScaling']))
    expect(summary.diffItems).toEqual([
      { id: 'regime.minOrderSizeUsdc', group: 'Core Strategy', label: 'Min Order Size (USDC)', before: '5', after: '5' },
    ])
  })
})
