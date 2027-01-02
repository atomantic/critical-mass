import { describe, expect, it } from 'vitest'
import { deriveEntryBlock } from '../src/utils/deriveEntryBlock.mjs'
import { CONFIG_TAB_FIELDS, CONFIG_TAB_IDS } from '../src/utils/regimeCardState.mjs'
import { resolveRemediationTarget } from '../src/utils/resolveRemediationTarget.mjs'

const NOW = 1_000_000
const EXCHANGE = 'coinbase'
const PAIR = 'BTC-USDC'

const healthyStatus = {
  lifecycle: { lifecycle: 'active' },
  risk: { isDrawdownPaused: false },
  pause: { spreadPaused: false, spreadPausedUntil: 0 },
  position: { cycleBuys: 1 },
  placementIntents: [{ needsAttention: false }],
  health: { mode: 'ACTIVE' },
  regime: { mode: 'HARVEST' },
  entryMode: 'reactive',
  entryGate: { insufficientFundsUntil: null, macroPaused: false, scalingDisabled: false },
  config: { maxCycleBuys: 10 },
}

const derive = (patch) => deriveEntryBlock({ ...healthyStatus, ...patch }, undefined, NOW)

describe('resolveRemediationTarget', () => {
  const actionableEntryBlockCases = [
    [{ risk: { isDrawdownPaused: true } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'maxDrawdownPercent'],
    [{ pause: { spreadPaused: true, spreadPausedUntil: NOW + 4200 } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'maxSpreadBps'],
    [{ position: { cycleBuys: 10 } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'maxCycleBuys'],
    [{ entryGate: { assetCapReached: true } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'maxAssetExposure'],
    [{ entryGate: { capitalCapReached: true } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'maxUsdcDeployed'],
    [{ entryGate: { dailyBuy: { reached: true } } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'dailyBuyLimitUsdc'],
    [{ entryGate: { scalingDisabled: true } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'flashMoveMult'],
    [{ entryGate: { macroPaused: true } }, '/coinbase/BTC-USDC/config?tab=automation', 'automation', 'macroEnabled'],
    [{ regime: { mode: 'TREND' }, entryGate: { sizeIsZero: true } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'trendScale'],
    [{ regime: { mode: 'CAUTION' }, entryGate: { sizeIsZero: true } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'cautionScale'],
    [{ regime: { mode: 'HARVEST' }, entryGate: { sizeIsZero: true } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'harvestScale'],
    [{ entryGate: { spacingHold: { reason: 'gap', nearPrice: 92000 } } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'entryMinGapPct'],
    [{ entryGate: { spacingHold: { reason: 'unsold_wait', until: NOW + 5_400_000 } } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'entryUnsoldWaitMs'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'open_orders_limit', until: NOW + 1 } } }, '/coinbase/BTC-USDC/config?tab=engine', 'engine', 'maxOpenOrders'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'empty_ladder', until: NOW + 1 } } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'ladderMaxAthDropPct'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'asset_cap', until: NOW + 1 } } }, '/coinbase/BTC-USDC/config?tab=risk', 'risk', 'maxAssetExposure'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'cycle_buys_limit', until: NOW + 1 } } }, '/coinbase/BTC-USDC/config?tab=core', 'core', 'maxCycleBuys'],
    [{ entryMode: 'ladder', entryGate: { ladderHold: { reason: 'macro_paused', until: NOW + 1 } } }, '/coinbase/BTC-USDC/config?tab=automation', 'automation', 'macroEnabled'],
    [{ placementIntents: [{ needsAttention: true }] }, '/coinbase/BTC-USDC/transactions', undefined, undefined],
    [{ health: { mode: 'AUTH_DENIED' } }, '/keys/coinbase', undefined, undefined],
    [{ health: { mode: 'ENGINE_DOWN' } }, '/coinbase/BTC-USDC/logs', undefined, undefined],
    [{ health: { mode: 'SAFE' } }, '/coinbase/BTC-USDC/logs', undefined, undefined],
    [{ entryGate: { insufficientFundsUntil: NOW + 30_000 } }, '/coinbase/BTC-USDC/logs', undefined, undefined],
    [{ entryGate: { rejectedUntil: NOW + 30_000 } }, '/coinbase/BTC-USDC/logs', undefined, undefined],
    [{ entryMode: 'ladder', entryGate: { insufficientFunds: true } }, '/coinbase/BTC-USDC/logs', undefined, undefined],
  ]

  it.each(actionableEntryBlockCases)(
    'maps derived entryBlock for %o to %s',
    (patch, expectedUrl, expectedTabId, expectedFieldKey) => {
      const entryBlock = derive(patch)
      expect(entryBlock).toBeTruthy()
      const target = resolveRemediationTarget({
        kind: 'entryBlock',
        entryBlock,
        exchange: EXCHANGE,
        pair: PAIR,
      })
      expect(target).not.toBeNull()
      expect(target.to).toBe(expectedUrl)
      expect(target.hint).toBeTruthy()
      expect(target.ariaLabel).toContain(target.hint)
      if (expectedTabId) {
        expect(target.tabId).toBe(expectedTabId)
        expect(CONFIG_TAB_IDS).toContain(target.tabId)
        const parsed = new URL(target.to, 'http://localhost')
        expect(CONFIG_TAB_IDS).toContain(parsed.searchParams.get('tab'))
        expect(CONFIG_TAB_FIELDS[target.tabId]).toContain(expectedFieldKey)
      }
    },
  )

  it.each([
    [{ lifecycle: { lifecycle: 'draining' } }],
    [{ lifecycle: { lifecycle: 'closed' } }],
    [{ entryMode: 'ladder', entryGate: { ladderHistoryPending: true } }],
    [{ health: { mode: 'STOPPED' } }],
  ])('returns null for non-actionable derived entryBlock %o', (patch) => {
    const entryBlock = derive(patch)
    expect(entryBlock).toBeTruthy()
    expect(resolveRemediationTarget({
      kind: 'entryBlock',
      entryBlock,
      exchange: EXCHANGE,
      pair: PAIR,
    })).toBeNull()
  })

  it('maps health modes to keys or logs and keeps healthy/stopped states static', () => {
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'AUTH_DENIED', exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/keys/coinbase',
      hint: 'Open Exchange Keys',
    })
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'AUTH_DENIED', denialScope: 'orders', exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/coinbase/BTC-USDC/logs',
      hint: 'Open Engine Logs',
    })
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'ENGINE_DOWN', exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/coinbase/BTC-USDC/logs',
      hint: 'Open Engine Logs',
    })
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'SAFE', exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/coinbase/BTC-USDC/logs',
      hint: 'Open Engine Logs',
    })
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'ACTIVE', exchange: EXCHANGE, pair: PAIR })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'STOPPED', exchange: EXCHANGE, pair: PAIR })).toBeNull()
  })

  it('maps ledgerGap, dailyBuyLimit, unavailable, and logs states', () => {
    const ledger = resolveRemediationTarget({ kind: 'ledgerGap', exchange: EXCHANGE, pair: PAIR })
    expect(ledger).toEqual({
      to: '/coinbase/BTC-USDC?reconcile=1',
      hint: 'Open ledger reconciliation',
      ariaLabel: 'Ledger gap — Open ledger reconciliation',
    })

    const daily = resolveRemediationTarget({ kind: 'dailyBuyLimit', exchange: EXCHANGE, pair: PAIR })
    expect(daily).toMatchObject({
      to: '/coinbase/BTC-USDC/config?tab=risk',
      hint: 'Open Risk & Safety settings',
      tabId: 'risk',
    })
    expect(CONFIG_TAB_IDS).toContain(daily.tabId)
    expect(CONFIG_TAB_FIELDS[daily.tabId]).toContain('dailyBuyLimitUsdc')

    expect(resolveRemediationTarget({ kind: 'unavailable', startup: null, exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/coinbase/BTC-USDC/logs',
      hint: 'Open Engine Logs',
    })
    expect(resolveRemediationTarget({ kind: 'unavailable', startup: { state: 'blocked' }, exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/coinbase/BTC-USDC/logs',
    })
    expect(resolveRemediationTarget({ kind: 'unavailable', startup: { state: 'retrying' }, exchange: EXCHANGE, pair: PAIR })).toMatchObject({
      to: '/coinbase/BTC-USDC/logs',
    })
    expect(resolveRemediationTarget({ kind: 'unavailable', startup: { state: 'starting' }, exchange: EXCHANGE, pair: PAIR })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'logs', exchange: EXCHANGE, pair: PAIR, label: 'Engine stopped' })).toEqual({
      to: '/coinbase/BTC-USDC/logs',
      hint: 'Open Engine Logs',
      ariaLabel: 'Engine stopped — Open Engine Logs',
    })
  })

  it('returns null when required route identifiers are missing', () => {
    expect(resolveRemediationTarget({ kind: 'entryBlock', entryBlock: 'drawdown pause', exchange: null, pair: PAIR })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'entryBlock', entryBlock: 'drawdown pause', exchange: EXCHANGE, pair: null })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'ledgerGap', exchange: EXCHANGE, pair: null })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'AUTH_DENIED', exchange: null, pair: null })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'health', healthMode: 'AUTH_DENIED', denialScope: 'orders', exchange: EXCHANGE, pair: null })).toBeNull()
    expect(resolveRemediationTarget({ kind: 'logs', exchange: EXCHANGE, pair: null })).toBeNull()
  })
})
