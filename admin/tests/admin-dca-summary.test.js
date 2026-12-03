// @vitest-environment node
import * as valueFormatters from '../src/utils/format.mjs'
// Render the DCA summary boundary: unavailable accounting must not look like
// measured zero profit, while a real zero from regime accounting stays valid.
import { beforeAll, it } from 'vitest'
import assert from 'node:assert/strict'
import { asHookModule } from './fixtures/hook-module-harness.js'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const adminRequire = createRequire(import.meta.url)
import React from 'react'
import Card from '../src/components/ui/Card'
import RetryBanner from '../src/components/ui/RetryBanner'
import { renderToStaticMarkup } from 'react-dom/server'
let Dashboard
let CostBasisDCA
let DcaHoldingsSummary
let StatCard
let ToggleSwitch
let formatCountdown

beforeAll(async () => {
  const { rolldown } = await import(pathToFileURL(adminRequire.resolve('rolldown')).href)
  const compile = async name => {
    const bundle = await rolldown({
      input: path.join(import.meta.dirname, `../src/components/${name}.jsx`),
      external: () => true,
      transform: { jsx: 'react' },
    })
    let code
    try { code = (await bundle.generate({ format: 'cjs' })).output[0].code }
    finally { await bundle.close() }
    const stubs = {
      react: React,
      './ui/Card': Card,
      '../ui/Card': Card,
      './ui/RetryBanner': RetryBanner,
      './ui/Button': ({ children, ...props }) => React.createElement('button', props, children),
      '../utils/plural.mjs': { plural: (n, s, p = `${s}s`) => `${n} ${n === 1 ? s : p}` },
      '../utils/pnlFormat.mjs': { pnlColorClass: n => (n >= 0 ? 'text-green-400' : 'text-red-400'), signedPrefix: n => (n >= 0 ? '+' : '') },
      '../utils/actionFailure.mjs': { describeActionFailure: (status, body) => body?.error || body?.message || `HTTP ${status}` },
      // Static markup never runs effects; polling is inert here.
      '../hooks/useRealtimeRefresh': asHookModule(() => {}),
      '../utils/intervals.mjs': { getIntervalMs: () => 86400000 },
      '../utils/countdown.mjs': { formatCountdown },
      './ui/StatCard': StatCard,
      '../ui/StatCard': StatCard,
      './dca/DcaHoldingsSummary': DcaHoldingsSummary,
      '../../utils/pnlFormat.mjs': { signedPrefix: n => (n >= 0 ? '+' : '') },
      '../../utils/format.mjs': valueFormatters,
      './ui/ToggleSwitch': ToggleSwitch,
      './ActivityFeed': () => null,
      './FailedSellPlacements': () => null,
      './DcaPlacementRecovery': () => null,
      './DcaPendingBuyRecovery': () => null,
      './ui/ModalDialog': () => null,
      './ui/ConfirmDialog': () => null,
      './ui/touchTarget': { TOUCH_TARGET: 'min-h-11' },
      '../utils/requestOwner.mjs': { createRequestOwner: () => ({}) },
      './useToast': { useToast: () => ({ addToast() {} }) },
      './regime/useDcaConversion': { fetchConvertPreview: async () => null },
      '../utils/format.mjs': valueFormatters,
      '../utils/productId.mjs': { getBaseCurrency: () => 'ETH', getQuoteCurrency: () => 'USDC' },
      '../utils/api': { pairQuery: () => '?pair=ETH-USDC' },
      '../utils/apiClient': { apiGet: async url => { const res = await fetch(url); const data = await res.json(); return { ok: res.ok, status: res.status, data, error: res.ok ? null : `HTTP ${res.status}` } } },
      '../utils/dashboardAction.mjs': { runDashboardAction() {} },
    }
    const m = { exports: {} }
    vm.runInNewContext(code, { React, module: m, exports: m.exports, require: name => {
      assert.ok(name in stubs, `Unexpected import ${name}`)
      return stubs[name]
    } })
    return m.exports.default || m.exports
  }
  ;({ formatCountdown } = await import('../src/utils/countdown.mjs'))
  StatCard = await compile('ui/StatCard')
  ToggleSwitch = await compile('ui/ToggleSwitch')
  DcaHoldingsSummary = await compile('dca/DcaHoldingsSummary')
  Dashboard = await compile('Dashboard')
  CostBasisDCA = await compile('CostBasisDCA')
})

const render = (realizedProfit, costBasis = {}) => renderToStaticMarkup(React.createElement(Dashboard, {
  summary: {
    config: { totalAllocation: 1000, productId: 'ETH-USDC' },
    state: { usdcFundSize: 900, assetReserves: 0.002, orders: [] },
    stats: { totalBuys: 2, totalSells: 1, pendingOrders: 0, allocationUsed: 200,
      allocationRemaining: 800, intervalsRun: 2, totalFees: 3, totalRebates: 1, netFees: 2, realizedProfit },
    costBasis, nextTrade: { enabled: true, remaining: 800, nextTradeAmount: 30,
      nextTradeTime: '2026-01-01T00:00:00.000Z' },
  },
}))

it('shows unavailable DCA realized profit instead of a green zero', () => {
  const html = render(null)
  assert.match(html, /Realized/)
  assert.equal(html.match(/>Realized<\/div><div[^>]*>([^<]*)<\/div>/)[1], '—')
  assert.match(html, /Unavailable for Simple DCA/)
  assert.match(html, /\$900\.00/)
  assert.match(html, /\$30\.00/)
})

it('continues to display a measured zero or nonzero realized profit', () => {
  assert.match(render(0), /\+\$0\.00/)
  assert.match(render(12.34), /\+\$12\.34/)
  assert.doesNotMatch(render(0), /Unavailable for Simple DCA/)
})

it('keeps unavailable Fibonacci holdings costs out of both accounting surfaces', () => {
  const html = render(null, null)
  assert.equal(html.match(/>Float P&amp;L<\/div><div[^>]*>([^<]*)<\/div>/)[1], '—')
  assert.match(html, /Unavailable for Fibonacci DCA/)
  assert.match(html, /Cost: —/)
  const costPage = renderToStaticMarkup(React.createElement(CostBasisDCA, {
    summary: { config: { dcaStrategy: 'fibonacci' }, costBasis: null },
  }))
  assert.match(costPage, /Cost basis is unavailable for Fibonacci DCA/)
  assert.doesNotMatch(costPage, /Run the bot/)
})
