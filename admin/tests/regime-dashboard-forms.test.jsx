import React from 'react'
import { describe, expect, it, vi } from 'vitest'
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
const draftPreview = `${readPreview}&maxCycleBuys=10&ladderMaxAthDropPct=80&ladderMinSpacingPct=0.5&ladderSpacingMode=sqrt&ladderSizeMode=linear`
const placeLadder = `POST ${base}/rebuild-ladder${pair}`
const applied = { success: true, persisted: true, applied: true }
const presets = {
  conservative: { kFactor: 0.9, minIntervalMs: 2000, maxIntervalMs: 90000, entryOffsetBps: 20, cautionScale: 0.4, trendScale: 0 },
  moderate: { kFactor: 0.6, minIntervalMs: 1000, maxIntervalMs: 60000, entryOffsetBps: 10, cautionScale: 0.5, trendScale: 0 },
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

function LadderWithToasts({ config, status, onSingleOrders }) {
  const { addToast } = useToast()
  return <LadderPanel quoteCurrency="USD" config={config} status={status}
    exchange="coinbase" pairQuery={pair} addToast={addToast} onSingleOrders={onSingleOrders} />
}

function AggressivenessWithToasts({ config, onStagePreset }) {
  return <AggressivenessControl config={config} presets={presets} onStagePreset={onStagePreset} />
}

async function mount({ apy = {}, Component, entryMode = 'ladder', statusPatch = {}, props = {} } = {}) {
  const config = {
    productId: 'BTC-USD', entryMode, maxCycleBuys: 10,
    baseSizeUsdc: 10, kFactor: 0.6, minIntervalMs: 1000, maxIntervalMs: 60000,
    tpMinPercent: 1, tpMaxPercent: 5, cautionScale: 0.5, trendScale: 0, maxUsdcDeployed: 1000,
    aggressiveness: 'moderate',
  }
  const status = {
    isRunning: true, config, market: { lastPrice: 100 },
    position: { cycleBuys: 1, lastEntryTime: 1, cyclesCompleted: 0, totalAsset: 0 },
    health: { mode: 'ACTIVE' },
    apy: { engineStartTime: 1, availableCapital: 500, capitalBasis: 1000, maxUsdcDeployed: 1000, ...apy },
    ...statusPatch,
  }
  const routes = {
    [`GET ${base}/status${pair}`]: { status },
    [`GET ${base}/config${pair}`]: { config },
    [`GET ${base}/fills/cycles${pair}`]: { detailFills: [], fillCount: 0, fillCycleGroups: [] },
    [`GET ${base}/chart-data${pair}`]: {},
    [`GET /api/coinbase/candles${pair}&granularity=ONE_MINUTE&limit=60`]: { candles: [] },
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
  const view = Component ? <Component config={config} status={status} {...props} /> : <RegimeDashboard pair="BTC-USD" />
  await act(async () => { render(view) })
  return { routes, calls: api.calls }
}

async function adjustCapital(value) {
  fireEvent.click(screen.getByRole('button', { name: /^Available:/ }))
  const input = screen.getByLabelText('Available ($)')
  expect(input.id).toBeTruthy()
  change('Available ($)', value)
  expect(screen.getByLabelText('Available ($)')).toBe(input)
  await act(async () => { click('Apply capital adjustment') })
}

describe('RegimeDashboard expanded operational forms', () => {
  it('opens the Available capital form with an associated label and submits the entered value', async () => {
    const { calls } = await mount()
    await adjustCapital('750')
    expect(await payloads(calls)).toEqual([{ regime: { depositedCapital: 1250, maxUsdcDeployed: 1250 } }])
  })

  it('raises deposited and max enough for a target when the position is already over max', async () => {
    const { calls } = await mount({
      apy: { availableCapital: 0, deployedInPosition: 15000, capitalBasis: 8000, maxUsdcDeployed: 10000 },
    })
    expect(screen.getByRole('button', { name: /over max by \$5,000\.00/ }).textContent).toMatch(/Available: \$0\.00/)
    await adjustCapital('1000')
    expect(await payloads(calls)).toEqual([{ regime: { depositedCapital: 14000, maxUsdcDeployed: 16000 } }])
  })

  it('blocks a capital adjust that would drop max deployed to $0 (#701)', async () => {
    const { calls } = await mount({ apy: { availableCapital: 500, capitalBasis: 5000, maxUsdcDeployed: 500 } })
    await adjustCapital('0')
    expect(await payloads(calls)).toHaveLength(0)
    expect(screen.getByRole('alert').textContent).toMatch(/max deployed capital/)
  })

  it('blocks a capital adjust that would land deposited capital below $0 (#701)', async () => {
    const { calls } = await mount({ apy: { availableCapital: 1000, capitalBasis: 500, maxUsdcDeployed: 2000 } })
    await adjustCapital('0')
    expect(await payloads(calls)).toHaveLength(0)
    expect(screen.getByRole('alert').textContent).toMatch(/cannot go below \$0/)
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
    change('Spacing Mode', 'linear')
    expect(await payloads(calls)).toHaveLength(0)
    await act(async () => { click('Save') })
    expect(await payloads(calls)).toEqual([{ regime: { ladderSpacingMode: 'linear' } }])
    expect(screen.getByLabelText('Spacing Mode').value).toBe('linear')
  })
})

describe('Keyboard focus while a request runs (#3727)', () => {
  it('keeps the capital input read-only and focused, sending one save', async () => {
    const { routes, calls } = await mount()
    const save = Promise.withResolvers()
    routes[putConfig] = () => save.promise
    click(/^Available:/)
    const input = screen.getByLabelText('Available ($)')
    change('Available ($)', '750')
    input.focus()
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    const apply = button('Applying capital adjustment')
    fireEvent.click(apply)
    expect(input.disabled).toBe(false)
    expect(input.readOnly).toBe(true)
    expect(apply.disabled).toBe(false)
    expect(apply.getAttribute('aria-disabled')).toBe('true')
    expect(button('Cancel capital adjustment').disabled).toBe(true)
    await act(async () => { save.resolve(invalid({ success: false, errors: ['bad'] })) })
    expect(await payloads(calls)).toHaveLength(1)
    expect(input.readOnly).toBe(false)
    expect(document.activeElement).toBe(input)
  })

  it('keeps Refresh Preview focused and sends one read while it runs', async () => {
    const { routes, calls } = await openPanel()
    const read = Promise.withResolvers()
    routes[readPreview] = () => read.promise
    const refresh = button('Refresh Preview')
    refresh.focus()
    await act(async () => { fireEvent.click(refresh) })
    fireEvent.click(refresh)
    expect(refresh.disabled).toBe(false)
    expect(refresh.getAttribute('aria-disabled')).toBe('true')
    expect(previews(calls)).toHaveLength(2)
    await act(async () => { read.resolve(invalid({ success: false, error: 'no' })) })
    expect(refresh.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(refresh)
  })
})

async function openPanel({ dashboard = false } = {}) {
  const network = await mount({ Component: dashboard ? undefined : LadderWithToasts })
  if (dashboard) {
    fireEvent.click(screen.getByRole('tab', { name: /Orders & Execution/ }))
  }
  await act(async () => { click('Rebuild Ladder') })
  expect(place().disabled).toBe(false)
  return network
}

describe('Entry mode switch on the fund page', () => {
  const pressed = name => button(name).getAttribute('aria-pressed')

  it('opens the ladder panel from single orders without the saved mode being ladder', async () => {
    const { calls } = await mount({ Component: LadderWithToasts, entryMode: 'reactive', statusPatch: { entryMode: 'reactive' } })
    expect(pressed('Single orders')).toBe('true')
    expect(pressed('Ladder')).toBe('false')
    expect(screen.getByText(/saved: Single orders/)).toBeTruthy()
    expect(queryButton('Rebuild Ladder')).toBeNull()
    await act(async () => { click('Ladder') })
    expect(previews(calls)).toHaveLength(1)
    expect(place().disabled).toBe(false)
  })

  it('switches a ladder to single orders through the cancel action', async () => {
    const onSingleOrders = vi.fn()
    await mount({ Component: LadderWithToasts, statusPatch: { entryMode: 'ladder' }, props: { onSingleOrders } })
    expect(pressed('Ladder')).toBe('true')
    click('Single orders')
    expect(onSingleOrders).toHaveBeenCalledTimes(1)
    click('Ladder')
    expect(onSingleOrders).toHaveBeenCalledTimes(1)
  })

  it('labels a one-off mode against the saved mode', async () => {
    await mount({ Component: LadderWithToasts, statusPatch: { entryMode: 'reactive', entryModeOverride: 'reactive' } })
    expect(screen.getByText('one-off · saved: Ladder')).toBeTruthy()
  })
})

describe('Rebuild Ladder settings, preview and placement gate (#851)', () => {
  it('announces a loaded ladder preview with its level count and budget', async () => {
    const { routes } = await openPanel()
    routes[readPreview] = { success: true, preview: { levels: [{ price: 90, sizeUsdc: 10, assetQty: 0.1 }], levelCount: 8, totalBudget: 960 } }
    await act(async () => { click('Refresh Preview') })
    expect(screen.getByText(/^Preview ready: 8 levels, budget/).getAttribute('role')).toBe('status')
  })

  it('previews draft settings without a config write, disables placement, and shows an inline status hint', async () => {
    const { routes, calls } = await openPanel()
    const oldPlace = place()
    routes[draftPreview] = preview(3)
    change('Size Mode', 'linear')
    expect(place()).toBeNull()
    await act(async () => { click('Preview Draft') })
    expect(button('Place 3 Orders').disabled).toBe(true)
    const hint = screen.getByText(/save or discard/i)
    expect(hint.getAttribute('role')).toBe('status')
    expect(previews(calls)).toHaveLength(2)
    expect(await payloads(calls)).toHaveLength(0)
    fireEvent.click(oldPlace)
    expect(rebuilds(calls)).toHaveLength(0)
  })

  it('explains an empty preview and offers no placement', async () => {
    const { routes } = await openPanel()
    routes[readPreview] = {
      success: true,
      preview: { levels: [], levelCount: 0, maxUsdcDeployed: 100, allocatedCapital: 25, exchangeBalance: 0, totalBudget: 0 },
    }
    await act(async () => { click('Refresh Preview') })
    expect(screen.getByText(/No ladder levels available/).getAttribute('role')).toBe('status')
    expect(screen.getByTitle('Max: $100.00 − Allocated: $25.00 · Exchange available: $0.00')).toBeTruthy()
    expect(place()).toBeNull()
  })

  it('names the ATH floor and the smallest working ATH Drop % when the floor is above the price', async () => {
    const { routes } = await openPanel()
    routes[readPreview] = {
      success: true,
      preview: { levels: [], levelCount: 0, lowerBound: 0, lowerBoundPct: 0, ath: 1000, currentPrice: 150, maxUsdcDeployed: 100, allocatedCapital: 0, exchangeBalance: 100, totalBudget: 100 },
    }
    await act(async () => { click('Refresh Preview') })
    const status = screen.getByText(/above the current price/)
    expect(status.getAttribute('role')).toBe('status')
    const message = status.textContent
    expect(message).toContain('$200.00')
    expect(message).toContain('above the current price')
    expect(message).toContain('above 85.0')
    expect(screen.queryByText(/No ladder levels available/)).toBeNull()
    expect(place()).toBeNull()
  })

  it('says no allowed ATH Drop % reaches the price when the price is below the lowest floor', async () => {
    const { routes } = await openPanel()
    routes[readPreview] = {
      success: true,
      preview: { levels: [], levelCount: 0, lowerBound: 0, lowerBoundPct: 0, ath: 1000, currentPrice: 0.5, maxUsdcDeployed: 100, allocatedCapital: 0, exchangeBalance: 100, totalBudget: 100 },
    }
    await act(async () => { click('Refresh Preview') })
    expect(screen.getByText(/even the maximum ATH Drop % \(99\.9\)/)).toBeTruthy()
  })

  it('saves all edited settings in one request, then previews the running ladder before allowing placement', async () => {
    const { routes, calls } = await openPanel()
    const save = Promise.withResolvers()
    const read = Promise.withResolvers()
    routes[putConfig] = () => save.promise
    routes[readPreview] = () => read.promise
    change('Size Mode', 'linear')
    change('Spacing Mode', 'linear')
    await act(async () => { click('Save') })
    expect(await payloads(calls)).toEqual([{ regime: { ladderSizeMode: 'linear', ladderSpacingMode: 'linear' } }])
    expect(place()).toBeNull()
    expect(previews(calls)).toHaveLength(1)
    await act(async () => { save.resolve(applied) })
    expect(previews(calls)).toHaveLength(2)
    expect(place()).toBeNull()
    await act(async () => { read.resolve(preview(7)) })
    expect(button('Place 7 Orders').disabled).toBe(false)
  })

  it('discards a stale draft preview response when an edit supersedes it', async () => {
    const { routes } = await openPanel()
    const old = Promise.withResolvers()
    routes[draftPreview] = () => old.promise
    change('Size Mode', 'linear')
    await act(async () => { click('Preview Draft') })
    change('Spacing Mode', 'exponential')
    await act(async () => { old.resolve(preview(42)) })
    expect(place()).toBeNull()
    expect(button('Preview Draft').disabled).toBe(false)
  })

  it('keeps a rejected draft available and lets a successful retry restore placement', async () => {
    const { routes, calls } = await openPanel()
    routes[putConfig] = invalid({ success: false, errors: ['bad'] })
    change('Size Mode', 'linear')
    await act(async () => { click('Save') })
    expect(screen.getByRole('alert').textContent).toContain('bad')
    expect(place()).toBeNull()
    expect(screen.getByLabelText('Size Mode').value).toBe('linear')
    routes[putConfig] = applied
    await act(async () => { click('Save') })
    expect(await payloads(calls)).toHaveLength(2)
    expect(place().disabled).toBe(false)
  })

  it('keeps placement blocked when settings persisted but were not applied live', async () => {
    const { routes } = await openPanel()
    routes[putConfig] = Response.json({ success: false, persisted: true, applied: false, error: 'engine down' }, { status: 503 })
    change('Size Mode', 'linear')
    await act(async () => { click('Save') })
    expect(place().disabled).toBe(true)
    expect(screen.getByRole('alert').textContent).toMatch(/did not apply/)
  })

  it('blocks preview and save for invalid text and never saves on blur', async () => {
    const { calls } = await openPanel()
    const athDrop = screen.getByLabelText('ATH Drop %')
    change('ATH Drop %', '0')
    fireEvent.blur(athDrop)
    expect(button('Preview Draft').disabled).toBe(true)
    expect(button('Save').disabled).toBe(true)
    change('ATH Drop %', '75')
    fireEvent.blur(athDrop)
    expect(await payloads(calls)).toHaveLength(0)
    expect(place()).toBeNull()
    await act(async () => { click('Save') })
    expect(await payloads(calls)).toEqual([{ regime: { ladderMaxAthDropPct: 75 } }])
    expect(place().disabled).toBe(false)
  })

  it('shows consistent range hints and validation errors for blank, out-of-range, and invalid-enum inputs', async () => {
    await openPanel()
    const athDrop = screen.getByLabelText('ATH Drop %')
    const minSpacing = screen.getByLabelText('Min Spacing %')
    const maxBuys = screen.getByLabelText('Max Cycle Buys')

    expect(document.getElementById(`${athDrop.id}-hint`)?.textContent).toBe('Range: above 0, up to 99.9')
    expect(document.getElementById(`${minSpacing.id}-hint`)?.textContent).toBe('Range: 0.01 or more, up to 5')
    expect(document.getElementById(`${maxBuys.id}-hint`)?.textContent).toBe('Range: 1 or more')

    change('ATH Drop %', '   ')
    change('Min Spacing %', '6')
    change('Max Cycle Buys', '0')
    expect(document.getElementById(`${athDrop.id}-error`)?.textContent).toBe('Must be above 0, up to 99.9.')
    expect(document.getElementById(`${minSpacing.id}-error`)?.textContent).toBe('Must be 0.01 or more, up to 5.')
    expect(document.getElementById(`${maxBuys.id}-error`)?.textContent).toBe('Must be 1 or more.')
    expect(button('Preview Draft').disabled).toBe(true)
    expect(button('Save').disabled).toBe(true)

    change('ATH Drop %', '80')
    change('Min Spacing %', '0.5')
    expect(button('Preview Draft').disabled).toBe(true)
    expect(button('Save').disabled).toBe(true)

    change('Max Cycle Buys', '25')
    expect(document.getElementById(`${maxBuys.id}-error`)).toBeNull()
    expect(button('Preview Draft').disabled).toBe(false)
    expect(button('Save').disabled).toBe(false)
  })

  it('rejects an invalid enum option and blocks preview and save until a valid option is chosen', async () => {
    const config = {
      ladderMaxAthDropPct: 80, ladderSpacingMode: 'bogus', ladderSizeMode: 'fibonacci',
      ladderMinSpacingPct: 0.5, maxCycleBuys: 10,
    }
    const status = { isRunning: true, entryMode: 'ladder', config: { entryMode: 'ladder' } }
    mockApi({ [readPreview]: () => preview(1) })
    await act(async () => { render(<LadderWithToasts config={config} status={status} />) })
    await act(async () => { click('Rebuild Ladder') })

    const spacing = screen.getByLabelText('Spacing Mode')
    expect(document.getElementById(`${spacing.id}-error`)?.textContent).toBe('Select a valid option.')
    expect(button('Refresh Preview').disabled).toBe(true)
  })

  it('shows the rungs Max Cycle Buys drops and lets it be raised inline', async () => {
    const { routes, calls } = await openPanel()
    routes[readPreview] = { success: true, preview: { ...preview(10).preview, trim: { builtCount: 30, reason: 'cycle_buys', cycleBuys: 40, maxCycleBuys: 50 } } }
    await act(async () => { click('Refresh Preview') })
    expect(screen.getByText('20 of 30 rungs dropped: 40 of 50 cycle buys used. Raise Max Cycle Buys to 70 or reset the cycle to place all 30.')).toBeTruthy()
    change('Max Cycle Buys', '500')
    routes[`${readPreview}&maxCycleBuys=500&ladderMaxAthDropPct=80&ladderMinSpacingPct=0.5&ladderSpacingMode=sqrt&ladderSizeMode=fibonacci`] = preview(30)
    await act(async () => { click('Preview Draft') })
    expect(new URL(previews(calls).at(-1).url).searchParams.get('maxCycleBuys')).toBe('500')
    expect(screen.queryByText(/rungs dropped/)).toBeNull()
  })

  describe('one-off target price', () => {
    const TARGET = 'Target price (this ladder only)'
    const targetPreview = `${readPreview}&floorPrice=40`

    it('previews and places a ladder down to the target without saving it', async () => {
      const { routes, calls } = await openPanel()
      routes[targetPreview] = preview(4)
      change(TARGET, '40')
      expect(place()).toBeNull()
      expect(screen.getByText('Not used: target price set')).toBeTruthy()
      await act(async () => { click('Refresh Preview') })
      fireEvent.click(button('Place 4 Orders'))
      expect(rebuilds(calls)).toHaveLength(0)
      const dialog = screen.getByRole('dialog', { name: 'Place 4 ladder orders?' })
      expect(dialog.textContent).toContain('$40.00')
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Place 4 Orders' })) })
      const [rebuild] = rebuilds(calls)
      expect(await rebuild.clone().json()).toEqual({ settings: { maxCycleBuys: 10, ladderMaxAthDropPct: 80, ladderMinSpacingPct: 0.5, ladderSpacingMode: 'sqrt', ladderSizeMode: 'fibonacci' }, floorPrice: 40 })
      expect(await payloads(calls)).toHaveLength(0)
    })

    it('cannot place a preview made for a different target', async () => {
      const { routes } = await openPanel()
      routes[targetPreview] = preview(4)
      change(TARGET, '40')
      await act(async () => { click('Refresh Preview') })
      expect(place()).toBeTruthy()
      change(TARGET, '35')
      expect(place()).toBeNull()
    })

    it('goes back to the ATH floor when the target is cleared', async () => {
      const { calls } = await openPanel()
      change(TARGET, '40')
      change(TARGET, '')
      await act(async () => { click('Refresh Preview') })
      expect(new URL(previews(calls).at(-1).url).searchParams.has('floorPrice')).toBe(false)
      expect(place()).toBeTruthy()
    })

    it('does not blame the ATH floor for an empty preview made with a target', async () => {
      const { routes } = await openPanel()
      routes[`${readPreview}&floorPrice=149.5`] = {
        success: true,
        preview: { levels: [], levelCount: 0, ath: 1000, currentPrice: 150, floorPrice: 149.5, floorSource: 'target', maxUsdcDeployed: 100, allocatedCapital: 0, exchangeBalance: 100, totalBudget: 100 },
      }
      change(TARGET, '149.5')
      await act(async () => { click('Refresh Preview') })
      const message = screen.getByText('No ladder levels available. Try a lower target price or check the remaining budget.')
      expect(message.getAttribute('role')).toBe('status')
      expect(place()).toBeNull()
    })

    it('rejects a target that is not a positive number', async () => {
      await openPanel()
      change(TARGET, '0')
      const input = screen.getByLabelText(TARGET)
      expect(input.getAttribute('aria-invalid')).toBe('true')
      const errorEl = document.getElementById(`${input.id}-error`)
      expect(errorEl?.textContent).toBe('Must be a positive number.')
      expect(errorEl?.getAttribute('role')).toBe('alert')
      expect(input.getAttribute('aria-describedby')).toContain(errorEl.id)
      expect(button('Refresh Preview').disabled).toBe(true)
    })
  })

  it('opens PlaceLadderConfirmation and posts only after confirming, locking dismissal while pending', async () => {
    const { routes, calls } = await openPanel()
    const rebuild = Promise.withResolvers()
    routes[placeLadder] = () => rebuild.promise

    fireEvent.click(place())
    expect(rebuilds(calls)).toHaveLength(0)
    let dialog = screen.getByRole('dialog', { name: 'Place 1 ladder order?' })
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rebuilds(calls)).toHaveLength(0)

    fireEvent.click(place())
    dialog = screen.getByRole('dialog', { name: 'Place 1 ladder order?' })
    const confirmButton = within(dialog).getByRole('button', { name: 'Place 1 Order' })
    fireEvent.click(confirmButton)
    fireEvent.click(confirmButton)
    expect(rebuilds(calls)).toHaveLength(1)
    expect(within(dialog).getByRole('button', { name: 'Placing...' }).getAttribute('aria-disabled')).toBe('true')
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
    const cancel = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
    await act(async () => { rebuild.resolve({ success: true, message: 'placed' }) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(findToast('Ladder Placed')).toBeTruthy()
  })
})

describe('Aggressiveness preview and stage (#951)', () => {
  it('selecting a preset immediately stages its parameters and shows the diff without any write', async () => {
    const onStagePreset = vi.fn()
    const { calls } = await mount({ Component: AggressivenessWithToasts, props: { onStagePreset } })
    const conservative = button(/Conservative/)
    expect(queryButton('Stage Conservative')).toBeNull()
    fireEvent.mouseEnter(conservative)
    expect(onStagePreset).not.toHaveBeenCalled()
    fireEvent.click(conservative)
    expect(await payloads(calls)).toHaveLength(0)
    expect(onStagePreset).toHaveBeenCalledExactlyOnceWith({ aggressiveness: 'conservative', ...presets.conservative })
    expect(queryButton('Stage Conservative')).toBeNull()
    expect(screen.getByText('k Factor')).toBeTruthy()
    expect(screen.queryByText('Max Cycle Buys')).toBeNull()
    expect(conservative.getAttribute('aria-pressed')).toBe('true')
    expect(conservative.className).toMatch(/min-h-11/)
  })
})
