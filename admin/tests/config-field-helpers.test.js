// @vitest-environment node
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { fieldValue } from '../src/utils/regimeFieldValue.mjs'
import { buildSavePayload } from '../src/utils/configSavePayload.mjs'

// Moved from tests/config-editor-write-gate.test.js (#868, #1983).
const { REGIME_DEFAULTS } = createRequire(import.meta.url)('../../src/config/config-utils')

describe('regime field helpers', () => {
  it('fieldValue shows a saved 0 or false as saved and an absent field as the shared default', () => {
    expect(fieldValue({ harvestScale: 0 }, 'harvestScale')).toBe(0)
    expect(fieldValue({ ladderAutoSwitch: false }, 'ladderAutoSwitch')).toBe(false)
    expect(fieldValue({ maxUsdcDeployed: 0 }, 'maxUsdcDeployed')).toBe(0)
    expect(fieldValue({}, 'kFactor')).toBe(REGIME_DEFAULTS.kFactor)
    expect(fieldValue(undefined, 'maxCycleBuys')).toBe(500)
    expect(fieldValue({ kFactor: null }, 'kFactor')).toBe(REGIME_DEFAULTS.kFactor)
  })

  it('an untouched form diffs to an empty save payload, with defaults shown for absent fields', () => {
    const baseline = { productId: 'BTC-USDC', dryRun: true, regime: { baseSizeUsdc: 0, harvestScale: 0 } }
    const draft = structuredClone(baseline)
    expect(buildSavePayload(draft, baseline)).toEqual({})
    expect(fieldValue(draft.regime, 'harvestScale')).toBe(0)
    expect(fieldValue(draft.regime, 'kFactor')).toBe(REGIME_DEFAULTS.kFactor)
  })
})
