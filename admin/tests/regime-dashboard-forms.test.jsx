import React from 'react'
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import LadderPanel from '../src/components/regime/LadderPanel'
import { useToast } from '../src/components/useToast'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { renderWithToasts as render } from './renderWithToasts'


const base = '/api/coinbase/regime'
const pair = '?pair=BTC-USD'
const putConfig = `PUT /api/coinbase/config${pair}`
const readPreview = `GET ${base}/preview-ladder${pair}`
const placeLadder = `POST ${base}/rebuild-ladder${pair}`
const applied = { success: true, persisted: true, applied: true }
const presets = {
  conservative: { kFactor: 0.9, minIntervalMs: 2000, maxIntervalMs: 90000, entryOffsetBps: 20, cautionScale: 0.4, trendScale: 0, maxCycleBuys: 6 },
  moderate: { kFactor: 0.6, minIntervalMs: 1000, maxIntervalMs: 60000, entryOffsetBps: 10, cautionScale: 0.5, trendScale: 0, maxCycleBuys: 10 },
}
const preview = levelCount => ({ success: true, preview: { levels: [{ price: 90, sizeUsdc: 10, assetQty: 0.1 }], levelCount } })
const button = (name, options) => screen.getByRole('button', { name, ...options })
const queryButton = name => screen.queryByRole('button', { name })
const click = name => fireEvent.click(button(name))
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const place = () => queryButton(/^Place \d+ Orders?$/)
const payloads = calls => Promise.all(calls.filter(request => request.method === 'PUT').map(request => request.clone().json()))
const rebuilds = calls => calls.filter(request => request.method === 'POST')
const previews = calls => calls.filter(request => new URL(request.url).pathname.endsWith('/preview-ladder'))
const findToast = label => screen.getByText(label).closest('[role="alert"]')
const invalid = body => Response.json(body, { status: 400 })

function LadderWithToasts({ config, status }) {
  const { addToast } = useToast()
  return <LadderPanel quoteCurrency="USD" config={config} status={status}
    exchange="coinbase" pairQuery={pair} addToast={addToast} />
}

function AggressivenessWithToasts({ config }) {
  const { addToast } = useToast()
  return <AggressivenessControl config={config} exchange="coinbase" pairQuery={pair}
    presets={presets} onConfigUpdate={() => {}} addToast={addToast} />
}

async function mount({ apy = {}, Component } = {}) {
  const config = {
    productId: 'BTC-USD', entryMode: 'ladder', maxCycleBuys: 10,
    baseSizeUsdc: 10, kFactor: 0.6, minIntervalMs: 1000, maxIntervalMs: 60000,
    tpMinPercent: 1, tpMaxPercent: 5, cautionScale: 0.5, trendScale: 0, maxUsdcDeployed: 1000,
    aggressiveness: 'moderate',
  }
  const status = {
    isRunning: true, config, market: { lastPrice: 100 },
    position: { cycleBuys: 1, lastEntryTime: 1, cyclesCompleted: 0, totalAsset: 0 },
    health: { mode: 'ACTIVE' },
    apy: { engineStartTime: 1, availableCapital: 500, depositedCapital: 1000, maxUsdcDeployed: 1000, ...apy },
  }
  const routes = {
    [`GET ${base}/status${pair}`]: { status },
    [`GET ${base}/config${pair}`]: { config },
    [`GET ${base}/fills/cycles${pair}`]: { detailFills: [], fillCount: 0, fillCycleGroups: [] },
    [`GET ${base}/chart-data${pair}`]: {},
    [`GET /api/coinbase/candles${pair}&granularity=ONE_MINUTE&limit=60`]: {},
    'GET /api/coinbase/state?pair=BTC-USD': {},
    'GET /api/presets/aggressiveness': { presets },
    [readPreview]: () => preview(1),
    [placeLadder]: { success: true, message: 'placed' },
  }
  routes[putConfig] = async request => {
    Object.assign(config, (await request.json()).regime)
    return { ...applied, config: { regime: config } }
  }
  if (!Component) fakeRealtime({ shared: true })
  const api = mockApi(routes)
  const view = Component ? <Component config={config} status={status} /> : <RegimeDashboard pair="BTC-USD" />
  await act(async () => { render(view) })
  return { routes, calls: api.calls }
}

async function adjustCapital(value) {
  fireEvent.click(screen.getByTitle('Click to adjust available capital (updates deposited & max)'))
  const input = screen.getByLabelText('Available: $')
  expect(input.id).toBeTruthy()
  change('Available: $', value)
  expect(screen.getByLabelText('Available: $')).toBe(input)
  await act(async () => { click('Apply capital adjustment') })
}

describe('RegimeDashboard expanded operational forms', () => {
  it('opens the Available capital form with an associated label and submits the entered value', async () => {
    const { calls } = await mount()
    await adjustCapital('750')
    expect(await payloads(calls)).toEqual([{ regime: { depositedCapital: 1250, maxUsdcDeployed: 1250 } }])
  })

  it('blocks a capital adjust that would drop max deployed below $1000 (#701)', async () => {
    const { calls } = await mount({ apy: { availableCapital: 1200, depositedCapital: 5000, maxUsdcDeployed: 1200 } })
    await adjustCapital('900')
    expect(await payloads(calls)).toHaveLength(0)
    expect(screen.getByRole('alert').textContent).toMatch(/\$1000/)
  })

  it('blocks a capital adjust that would land deposited capital between $0 and $100 (#701)', async () => {
    const { calls } = await mount({ apy: { availableCapital: 1000, depositedCapital: 1000, maxUsdcDeployed: 1000 } })
    await adjustCapital('50')
    expect(await payloads(calls)).toHaveLength(0)
    expect(screen.getByRole('alert').textContent).toMatch(/\$100/)
  })

  it('reports the server-applied deposited and max values in the success toast (#701)', async () => {
    await mount()
    await adjustCapital('750')
    const toast = screen.getByRole('alert')
    expect(toast.className).toMatch(/green/)
    expect(toast.textContent).toMatch(/deposited: \$1,250\.00, max: \$1,250\.00/)
  })

  it('reads the applied capital from the nested config.regime of the reply, not from what was sent', async () => {
    const { routes } = await mount()
    routes[putConfig] = { ...applied, config: { regime: { depositedCapital: 1300, maxUsdcDeployed: 1100 } } }
    await adjustCapital('750')
    expect(screen.getByRole('alert').textContent).toMatch(/deposited: \$1,300\.00, max: \$1,100\.00/)
  })

  it('opens Rebuild Ladder with distinct label targets and saves a spacing selection', async () => {
    const { calls } = await openPanel({ dashboard: true })
    const controls = ['ATH Drop %', 'Spacing Mode', 'Size Mode', 'Min Spacing %'].map(label => screen.getByLabelText(label))
    expect(controls.every(control => control.id)).toBe(true)
    expect(new Set(controls.map(control => control.id)).size).toBe(4)
    await act(async () => { change('Spacing Mode', 'linear') })
    expect(await payloads(calls)).toEqual([{ regime: { ladderSpacingMode: 'linear' } }])
    expect(screen.getByLabelText('Spacing Mode').value).toBe('linear')
  })
})

async function openPanel({ dashboard = false } = {}) {
  const network = await mount({ Component: dashboard ? undefined : LadderWithToasts })
  await act(async () => { click('Rebuild Ladder') })
  expect(place().disabled).toBe(false)
  return network
}

describe('Rebuild Ladder settings, preview and placement gate (#851)', () => {
  it('explains empty previews and prevents placement from an older preview', async () => {
    const { routes, calls } = await openPanel()
    const oldPlace = place()
    routes[readPreview] = {
      success: true,
      preview: { levels: [], levelCount: 0, maxUsdcDeployed: 100, allocatedCapital: 25, exchangeBalance: 0, totalBudget: 0 },
    }
    await act(async () => { change('Size Mode', 'linear') })
    expect(screen.getByText(/No ladder levels available/).getAttribute('role')).toBe('status')
    expect(screen.getByTitle('Max: $100.00 − Allocated: $25.00 · Exchange available: $0.00')).toBeTruthy()
    const panel = within(screen.getByText('Ladder Settings').parentElement)
    expect(panel.queryByRole('table')).toBeNull()
    expect(panel.queryByText(/ — /)).toBeNull()
    expect(place()).toBeNull()
    fireEvent.click(oldPlace)
    expect(rebuilds(calls)).toHaveLength(0)
  })

  it('revokes the preview on edit, blocks Place during save and preview, and restores it once applied', async () => {
    const { routes, calls } = await openPanel()
    const save = Promise.withResolvers()
    const next = Promise.withResolvers()
    routes[putConfig] = () => save.promise
    routes[readPreview] = () => next.promise
    change('Size Mode', 'linear')
    expect(place()).toBeNull()
    expect(screen.getByLabelText('Size Mode').value).toBe('linear')
    expect(rebuilds(calls)).toHaveLength(0)
    await act(async () => { save.resolve(applied) })
    expect(place()).toBeNull()
    await act(async () => { next.resolve(preview(7)) })
    expect(button('Place 7 Orders').disabled).toBe(false)
  })

  it('serializes saves and previews only the latest edit', async () => {
    const { routes, calls } = await openPanel()
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    const next = Promise.withResolvers()
    const saves = [first, second]
    routes[putConfig] = () => saves.shift().promise
    routes[readPreview] = () => next.promise
    const before = previews(calls).length
    change('Size Mode', 'linear')
    change('Spacing Mode', 'linear')
    await act(async () => {})
    expect(await payloads(calls)).toEqual([{ regime: { ladderSizeMode: 'linear' } }])
    await act(async () => { first.resolve(applied) })
    expect(await payloads(calls)).toEqual([{ regime: { ladderSizeMode: 'linear' } }, { regime: { ladderSpacingMode: 'linear' } }])
    expect(previews(calls)).toHaveLength(before)
    await act(async () => { second.resolve(applied) })
    expect(previews(calls)).toHaveLength(before + 1)
    await act(async () => { next.resolve(preview(99)) })
    expect(button('Place 99 Orders')).toBeTruthy()
  })

  it('discards a stale preview response when a newer edit supersedes it', async () => {
    const { routes } = await openPanel()
    const old = Promise.withResolvers()
    routes[readPreview] = () => old.promise
    await act(async () => { change('Size Mode', 'linear') })
    const second = Promise.withResolvers()
    routes[putConfig] = () => second.promise
    routes[readPreview] = () => preview(1)
    change('Spacing Mode', 'exponential')
    await act(async () => { old.resolve(preview(42)) })
    expect(place()).toBeNull()
    await act(async () => { second.resolve(applied) })
    expect(button('Place 1 Order')).toBeTruthy()
  })

  it('never posts a rebuild while a save is pending, even on repeated interactions', async () => {
    const { routes, calls } = await openPanel()
    const oldPlace = place()
    const save = Promise.withResolvers()
    routes[putConfig] = () => save.promise
    change('Size Mode', 'linear')
    expect(place()).toBeNull()
    fireEvent.click(oldPlace)
    fireEvent.click(oldPlace)
    expect(rebuilds(calls)).toHaveLength(0)
    await act(async () => { save.resolve(applied) })
  })

  it('blocks placement after a rejected save, offers only Revert, and recovers transient failures via Retry', async () => {
    const { routes, calls } = await openPanel()
    routes[putConfig] = invalid({ success: false, errors: ['bad'] })
    await act(async () => { change('Size Mode', 'linear') })
    expect(place()).toBeNull()
    expect(findToast('Ladder settings not saved')).toBeTruthy()
    expect(queryButton('Retry')).toBeNull()
    await act(async () => { click('Revert') })
    expect(screen.getByLabelText('Size Mode').value).toBe('fibonacci')
    expect(place().disabled).toBe(false)

    routes[putConfig] = invalid({ success: false })
    await act(async () => { change('Size Mode', 'flat') })
    expect(place()).toBeNull()
    routes[putConfig] = applied
    await act(async () => { click('Retry') })
    expect(await payloads(calls)).toHaveLength(3)
    expect(place().disabled).toBe(false)
  })

  it('humanizes a rejected numeric draft and saves the full corrected draft before enabling Place', async () => {
    const { routes, calls } = await openPanel()
    const oldPlace = place()
    const athDrop = screen.getByLabelText('ATH Drop %')
    routes[putConfig] = invalid({ errors: ['ladderMaxAthDropPct must be between 10 and 95'] })
    await act(async () => {
      change('ATH Drop %', '5')
      fireEvent.blur(athDrop)
    })
    expect(findToast('Max ATH Drop % must be between 10 and 95')).toBeTruthy()
    expect(screen.getByText(/Not saved: Max ATH Drop % must be between 10 and 95\. Change the value or Revert\./)).toBeTruthy()
    expect(queryButton('Retry')).toBeNull()
    expect(button('Revert')).toBeTruthy()
    fireEvent.click(oldPlace)
    expect(rebuilds(calls)).toHaveLength(0)

    const save = Promise.withResolvers()
    routes[putConfig] = () => save.promise
    await act(async () => {
      change('ATH Drop %', '75')
      fireEvent.blur(athDrop)
    })
    expect((await payloads(calls))[1]).toEqual({ regime: {
      ladderMaxAthDropPct: 75, ladderSpacingMode: 'sqrt', ladderSizeMode: 'fibonacci', ladderMinSpacingPct: 0.5,
    } })
    expect(place()).toBeNull()
    fireEvent.click(oldPlace)
    expect(rebuilds(calls)).toHaveLength(0)
    await act(async () => { save.resolve({ success: true, applied: true }) })
    expect(place().disabled).toBe(false)
    expect(document.getElementById(athDrop.getAttribute('aria-describedby')).textContent).toBe('Range: 10–95')
  })

  it('offers Retry after a network failure without allowing placement from an older preview', async () => {
    const { routes, calls } = await openPanel()
    const oldPlace = place()
    routes[putConfig] = () => { throw new Error('Network offline') }
    await act(async () => { change('Size Mode', 'flat') })
    expect(findToast('Network offline')).toBeTruthy()
    fireEvent.click(oldPlace)
    expect(rebuilds(calls)).toHaveLength(0)
    routes[putConfig] = applied
    await act(async () => { click('Retry') })
    expect(place().disabled).toBe(false)
  })

  it('keeps placement blocked when settings persisted but were not applied live', async () => {
    const { routes } = await openPanel()
    routes[putConfig] = Response.json({ success: false, persisted: true, applied: false, error: 'engine down' }, { status: 503 })
    await act(async () => { change('Size Mode', 'linear') })
    expect(place()).toBeNull()
    expect(findToast('Not Applied')).toBeTruthy()
    expect(queryButton('Revert')).toBeNull()
    expect(queryButton('Retry')).toBeNull()
  })

  it('revokes the preview while a numeric field is edited but not yet saved', async () => {
    const { calls } = await openPanel()
    change('Min Spacing %', '2')
    expect(place()).toBeNull()
    expect(rebuilds(calls)).toHaveLength(0)
    await act(async () => { fireEvent.blur(screen.getByLabelText('Min Spacing %')) })
    expect(await payloads(calls)).toHaveLength(1)
    expect(place().disabled).toBe(false)
  })

  it('posts the rebuild once the latest settings and preview are confirmed', async () => {
    const { routes, calls } = await openPanel()
    const rebuild = Promise.withResolvers()
    routes[placeLadder] = () => rebuild.promise
    const submit = place()
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(rebuilds(calls)).toHaveLength(1)
    expect(button('Placing...').disabled).toBe(true)
    await act(async () => { rebuild.resolve({ success: true, message: 'placed' }) })
    expect(findToast('Ladder Placed')).toBeTruthy()
  })
})

describe('Aggressiveness preview and apply (#951)', () => {
  it('selecting a preset previews its parameters without any write', async () => {
    const { calls } = await mount()
    const conservative = button(/Conservative/)
    expect(queryButton('Apply Conservative')).toBeNull()
    fireEvent.mouseEnter(conservative)
    expect(queryButton('Apply Conservative')).toBeNull()
    fireEvent.click(conservative)
    expect(await payloads(calls)).toHaveLength(0)
    expect(button('Apply Conservative')).toBeTruthy()
    expect(within(button('Apply Conservative').parentElement.parentElement).getByText('k Factor')).toBeTruthy()
    expect(conservative.getAttribute('aria-pressed')).toBe('true')
    expect(conservative.className).toMatch(/min-h-11/)
  })

  it('Apply sends the selected preset payload once and blocks duplicates while pending', async () => {
    const { routes, calls } = await mount({ Component: AggressivenessWithToasts })
    const save = Promise.withResolvers()
    routes[putConfig] = () => save.promise
    click(/Conservative/)
    const submit = button('Apply Conservative')
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(button('Applying...').disabled).toBe(true)
    expect(button(/Conservative/).disabled).toBe(true)
    expect(await payloads(calls)).toEqual([{ regime: { aggressiveness: 'conservative', ...presets.conservative } }])
    await act(async () => { save.resolve({ success: true, applied: true }) })
  })

  it('keeps the preview and applied indicator after a failed Apply', async () => {
    const { routes, calls } = await mount({ Component: AggressivenessWithToasts })
    routes[putConfig] = Response.json({ error: 'conflict' }, { status: 409 })
    click(/Conservative/)
    await act(async () => { click('Apply Conservative') })
    expect(await payloads(calls)).toHaveLength(1)
    expect(findToast('Could not update aggressiveness').textContent).toContain('conflict')
    expect(button('Apply Conservative')).toBeTruthy()
    expect(button(/Conservative/, { pressed: true }).getAttribute('aria-pressed')).toBe('true')
  })
})
