import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import LongTermBiasPanel from '../src/components/regime/LongTermBiasPanel'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import CurrentRegimeCard from '../src/components/regime/CurrentRegimeCard'
import { jsonReply, mockApi } from './fixtures/vitestApi'

vi.mock('../src/components/regime/RegimeHelp', () => ({ ConfigTooltip: ({ tip }) => <span data-testid="tip">{tip}</span> }))

const presets = {
  conservative: { kFactor: 0.8 }, moderate: { kFactor: 0.65 },
  aggressive: { kFactor: 0.5 }, maximum: { kFactor: 0.3 },
}
const recommendation = (over = {}) => ({
  level: 'conservative', trendLevel: 'conservative', target: 'conservative', cashLowered: false,
  reason: 'Conservative: price is 34% below its 200-day average',
  votes: { priceAbove200: false, sma50Above200: false, sma200Rising: true },
  distancePct: -34.2, sma50: 90, sma200: 100, asOf: 1,
  ...over,
})
const aggressivenessStatus = (over = {}) => ({
  active: true, inactiveReason: null, currentLevel: 'moderate', recommendation: recommendation(),
  used: 0.45, autoFollow: false, pacing: { enabled: false, multiplier: 1, ladderShare: 1 },
  lastError: null, advisory: null, ...over,
})
const baseProps = () => ({
  exchange: 'coinbase', pairQuery: '?pair=BTC-USDC', presets,
  config: { aggressiveness: 'moderate', kFactor: 0.65 },
  aggressiveness: aggressivenessStatus(), bias: null,
  onConfigUpdate: vi.fn(), addToast: vi.fn(),
})
const puts = (fetchMock) => fetchMock.mock.calls.filter(([, o]) => o?.method === 'PUT')
const stubSave = (status = 200, body = { success: true, config: {} }) =>
  mockApi(['PUT /api/coinbase/config?pair=BTC-USDC'], async () => jsonReply(body, status))

describe('recommendation panel', () => {
  it('shows the recommended level, reason, three signals and cash used', () => {
    render(<LongTermBiasPanel {...baseProps()} />)
    expect(screen.getByRole('heading', { name: /Recommended Aggressiveness/ })).toBeTruthy()
    expect(screen.getByText('Conservative: price is 34% below its 200-day average')).toBeTruthy()
    expect(screen.getByText('Price above 200-day average').nextSibling.textContent).toBe('No')
    expect(screen.getByText('50-day above 200-day').nextSibling.textContent).toBe('No')
    expect(screen.getByText('200-day average rising').nextSibling.textContent).toBe('Yes')
    expect(screen.getByText('Distance from 200-day average').nextSibling.textContent).toBe('-34.2%')
    expect(screen.getByText('Cash used').nextSibling.textContent).toBe('45%')
  })

  it('shows unknown cash used as unknown, never 0%', () => {
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={aggressivenessStatus({ used: null })} />)
    expect(screen.getByText('Cash used').nextSibling.textContent).toBe('Unknown')
    expect(screen.queryByText('0%')).toBeNull()
  })

  it('says it is waiting when active with no recommendation yet', () => {
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={aggressivenessStatus({ recommendation: null })} />)
    expect(screen.getByText('Waiting for the first market data update.')).toBeTruthy()
  })

  it('with no usable recommendation shows its reason, no Apply button and no Conservative', () => {
    const reason = 'No recommendation yet: fewer than 220 days of daily closes'
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={aggressivenessStatus({
      recommendation: recommendation({ level: null, reason, votes: null, distancePct: null }),
    })} />)
    expect(screen.getByText(reason)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Apply Suggested/ })).toBeNull()
    expect(screen.queryByText('Conservative')).toBeNull()
  })

  it('says a recommendation appears while running when a stopped fund has no aggressiveness', () => {
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={null} isRunning={false} config={{ macroEnabled: true }} />)
    expect(screen.getByText('The recommendation shows while the fund is running.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Apply Suggested/ })).toBeNull()
  })

  it('shows lastError in plain words', () => {
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={aggressivenessStatus({
      lastError: 'could not save Conservative, level unchanged: disk full',
    })} />)
    expect(screen.getByRole('alert').textContent).toBe('Auto-follow problem: could not save Conservative, level unchanged: disk full')
  })

  it('scrubs raw backend error text in lastError through formatOperatorErrorText', () => {
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={aggressivenessStatus({
      lastError: 'Engine unavailable: IPC not connected (coinbase)',
    })} />)
    const text = screen.getByRole('alert').textContent
    expect(text).toContain('Auto-follow problem:')
    expect(text).not.toContain('IPC not connected')
    expect(text).toContain('Coinbase engine is offline')
  })

  it('applies the recommended level through the fund config', async () => {
    const props = baseProps()
    const fetchMock = stubSave().fetch
    render(<LongTermBiasPanel {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Apply Suggested (Conservative)' }))
    await waitFor(() => expect(props.onConfigUpdate).toHaveBeenCalled())
    expect(JSON.parse(puts(fetchMock)[0][1].body)).toEqual({ regime: { aggressiveness: 'conservative', kFactor: 0.8 } })
  })

  it('keeps Apply Suggested focused and sends one save while it runs (#3727)', async () => {
    const save = Promise.withResolvers()
    const fetchMock = mockApi(['PUT /api/coinbase/config?pair=BTC-USDC'], () => save.promise).fetch
    render(<LongTermBiasPanel {...baseProps()} />)
    const apply = screen.getByRole('button', { name: 'Apply Suggested (Conservative)' })
    apply.focus()
    fireEvent.click(apply)
    fireEvent.click(apply)
    expect(apply.textContent).toBe('Applying…')
    expect(apply.disabled).toBe(false)
    expect(apply.getAttribute('aria-disabled')).toBe('true')
    await act(async () => { save.resolve(jsonReply({ success: false, errors: ['bad'] }, 400)) })
    expect(puts(fetchMock)).toHaveLength(1)
    expect(apply.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(apply)
  })

  it('hides Apply Suggested while Auto-follow is on', () => {
    const props = baseProps()
    render(<LongTermBiasPanel {...props} config={{ ...props.config, aggressivenessAutoFollow: true }}
      aggressiveness={aggressivenessStatus({ autoFollow: true })} />)
    expect(screen.queryByRole('button', { name: /Apply Suggested/ })).toBeNull()
  })

  it('renders an inline preset error alert with Retry presets when presets fail to load while a recommendation is present', () => {
    const onRetryPresets = vi.fn()
    render(
      <LongTermBiasPanel
        {...baseProps()}
        presets={null}
        presetsError="Presets unavailable (HTTP 503)"
        onRetryPresets={onRetryPresets}
      />,
    )
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('Presets unavailable (HTTP 503)')
    expect(screen.queryByRole('button', { name: /Apply Suggested/ })).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry presets' }))
    expect(onRetryPresets).toHaveBeenCalledTimes(1)
  })
})

describe('the two switches', () => {
  it('saves each switch on its own through the fund config and shows the saved state', async () => {
    const props = baseProps()
    const fetchMock = stubSave().fetch
    const view = render(<LongTermBiasPanel {...props} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-follow Recommendation' }))
    await waitFor(() => expect(props.onConfigUpdate).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('switch', { name: 'Cash Pacing' }))
    await waitFor(() => expect(props.onConfigUpdate).toHaveBeenCalledTimes(2))
    expect(puts(fetchMock).map(([, o]) => JSON.parse(o.body))).toEqual([
      { regime: { aggressivenessAutoFollow: true } },
      { regime: { cashPacingEnabled: true } },
    ])
    // The switch follows the refetched config, not the click.
    expect(screen.getByRole('switch', { name: 'Cash Pacing' }).getAttribute('aria-checked')).toBe('false')
    view.rerender(<LongTermBiasPanel {...props} config={{ ...props.config, cashPacingEnabled: true }} />)
    expect(screen.getByRole('switch', { name: 'Cash Pacing' }).getAttribute('aria-checked')).toBe('true')
  })

  it('shows a refused save via toast only and leaves the switch where the config says', async () => {
    const props = baseProps()
    stubSave(400, { error: 'Apply an aggressiveness level before turning on Auto-follow.' })
    render(<LongTermBiasPanel {...props} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-follow Recommendation' }))
    await waitFor(() => expect(props.addToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      title: 'Could not change Auto-follow',
      message: expect.stringContaining('Apply an aggressiveness level'),
    })))
    expect(props.addToast).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(props.onConfigUpdate).not.toHaveBeenCalled()
    expect(screen.getByRole('switch', { name: 'Auto-follow Recommendation' }).getAttribute('aria-checked')).toBe('false')
  })

  it('refetches and warns when a switch is saved but not applied', async () => {
    const props = baseProps()
    stubSave(503, { persisted: true, applied: false, error: 'Saved, but engine unavailable. Restart required.' })
    render(<LongTermBiasPanel {...props} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Cash Pacing' }))
    await waitFor(() => expect(props.onConfigUpdate).toHaveBeenCalledTimes(1))
    expect(props.addToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }))
  })

  it('disables both switches with the reason when Macro Regime is off', () => {
    const props = baseProps()
    render(<LongTermBiasPanel {...props} aggressiveness={aggressivenessStatus({
      active: false, inactiveReason: 'Macro Regime is off', recommendation: null,
    })} />)
    expect(screen.getByRole('switch', { name: 'Auto-follow Recommendation' }).disabled).toBe(true)
    expect(screen.getByRole('switch', { name: 'Cash Pacing' }).disabled).toBe(true)
    const hints = ['Auto-follow Recommendation', 'Cash Pacing'].map(name =>
      document.getElementById(screen.getByRole('switch', { name }).getAttribute('aria-describedby')).textContent)
    expect(hints).toEqual(['Macro Regime is off. Turn it on to use these.', 'Macro Regime is off. Turn it on to use these.'])
  })

  it('reads Macro Regime off from the config when the status carries no aggressiveness', () => {
    render(<LongTermBiasPanel {...baseProps()} aggressiveness={null} isRunning config={{ macroEnabled: false }} />)
    expect(screen.getByRole('switch', { name: 'Cash Pacing' }).disabled).toBe(true)
    expect(screen.getAllByText('Macro Regime is off. Turn it on to use these.')).toHaveLength(2)
    expect(screen.queryByText('The recommendation shows while the fund is running.')).toBeNull()
  })

  it('says a recommendation shows while running only for a stopped fund', () => {
    const view = render(<LongTermBiasPanel {...baseProps()} aggressiveness={null} isRunning={false} config={{ macroEnabled: true }} />)
    expect(screen.getByText('The recommendation shows while the fund is running.')).toBeTruthy()
    view.rerender(<LongTermBiasPanel {...baseProps()} aggressiveness={null} isRunning={false} config={{ macroEnabled: false }} />)
    expect(screen.queryByText('The recommendation shows while the fund is running.')).toBeNull()
    view.rerender(<LongTermBiasPanel {...baseProps()} aggressiveness={null} isRunning config={{ macroEnabled: true }} />)
    expect(screen.queryByText('The recommendation shows while the fund is running.')).toBeNull()
  })

  it('names the fund in switch save toasts', async () => {
    const props = baseProps()
    stubSave(400, { error: 'Nope.' })
    render(<LongTermBiasPanel {...props} />)
    fireEvent.click(screen.getByRole('switch', { name: 'Cash Pacing' }))
    await waitFor(() => expect(props.addToast).toHaveBeenCalled())
    expect(props.addToast.mock.calls[0][0].message).toContain('coinbase BTC-USDC')
  })

  it('recommends both switches together when only one is on', () => {
    const line = 'Auto-follow and Cash Pacing work best together.'
    const props = baseProps()
    const view = render(<LongTermBiasPanel {...props} />)
    expect(screen.queryByText(line)).toBeNull()
    view.rerender(<LongTermBiasPanel {...props} config={{ ...props.config, cashPacingEnabled: true }} />)
    expect(screen.getByText(line)).toBeTruthy()
    view.rerender(<LongTermBiasPanel {...props} config={{ ...props.config, cashPacingEnabled: true, aggressivenessAutoFollow: true }} />)
    expect(screen.queryByText(line)).toBeNull()
  })

  it('disables Auto-follow on a customized fund and says to apply a level first', () => {
    const props = baseProps()
    render(<LongTermBiasPanel {...props} config={{ aggressiveness: 'moderate', kFactor: 0.7 }} />)
    expect(screen.getByRole('switch', { name: 'Auto-follow Recommendation' }).disabled).toBe(true)
    expect(screen.getByRole('switch', { name: 'Cash Pacing' }).disabled).toBe(false)
    expect(screen.getByText('Apply an aggressiveness level first.')).toBeTruthy()
  })

  it('lets a customized fund that follows turn Auto-follow off', () => {
    const props = baseProps()
    render(<LongTermBiasPanel {...props} config={{ aggressiveness: 'moderate', kFactor: 0.7, aggressivenessAutoFollow: true }} />)
    expect(screen.getByRole('switch', { name: 'Auto-follow Recommendation' }).disabled).toBe(false)
  })

  it('says plainly that Aggressive and Maximum are never slowed', () => {
    render(<LongTermBiasPanel {...baseProps()} />)
    const hint = document.getElementById(screen.getByRole('switch', { name: 'Cash Pacing' }).getAttribute('aria-describedby'))
    expect(hint.textContent).toContain('Aggressive and Maximum are never slowed, even in a downtrend.')
  })
})

describe('current pacing', () => {
  const pacing = (over) => aggressivenessStatus({ pacing: { enabled: true, multiplier: 1, ladderShare: 1, ...over } })
  const show = (status, config = {}) => render(<LongTermBiasPanel {...baseProps()}
    config={{ aggressiveness: 'moderate', kFactor: 0.65, cashPacingEnabled: true, ...config }} aggressiveness={status} />)

  it('shows the size multiplier and ladder share when buys are slowed', () => {
    show(pacing({ multiplier: 0.35, ladderShare: 0.25 }))
    expect(screen.getByText('Buys at 35% of normal size. Ladders use 25% of remaining cash.')).toBeTruthy()
  })

  it('shows "Using cash freely" at Aggressive and Maximum and in an uptrend', () => {
    show(pacing({}))
    expect(screen.getByText('Using cash freely')).toBeTruthy()
  })

  it('does not claim a slowdown when the multiplier is 1 only because no cash is used', () => {
    show(pacing({ multiplier: 1, ladderShare: 0.4 }))
    expect(screen.queryByText('Using cash freely')).toBeNull()
    expect(screen.queryByText(/of normal size/)).toBeNull()
    expect(screen.getByText('Buys at full size while little cash is used. Ladders use 40% of remaining cash.')).toBeTruthy()
  })

  it.each([
    [0.004, 'Buys at less than 1% of normal size, or the minimum order less often.'],
    [0.2, 'Buys at 20% of normal size, or the minimum order less often.'],
    [0.25, 'Buys at 25% of normal size.'],
    [0.7, 'Buys at 70% of normal size.'],
  ])('words a multiplier of %s', (multiplier, text) => {
    show(pacing({ multiplier }))
    expect(screen.getByText(text)).toBeTruthy()
  })

  it('counts 99.5% or more as full size', () => {
    show(pacing({ multiplier: 0.996 }))
    expect(screen.getByText('Using cash freely')).toBeTruthy()
  })

  it('shows no pacing line when Cash Pacing is off or the panel is inactive', () => {
    const view = render(<LongTermBiasPanel {...baseProps()} aggressiveness={aggressivenessStatus()} />)
    expect(view.container.textContent).not.toMatch(/Using cash freely|of normal size/)
    view.unmount()
    show(aggressivenessStatus({ active: false, inactiveReason: 'Long-Term Bias is off',
      pacing: { enabled: true, multiplier: 1, ladderShare: 1 } }))
    expect(screen.queryByText('Using cash freely')).toBeNull()
  })
})

describe('manual level staging', () => {
  it('immediately stages aggressivenessAutoFollow: false when Auto-follow is on without writing directly', () => {
    const onStagePreset = vi.fn()
    const props = { config: { aggressiveness: 'moderate', aggressivenessAutoFollow: true }, presets, onStagePreset }
    const fetchMock = stubSave().fetch
    render(<AggressivenessControl {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Conservative' }))
    expect(screen.queryByRole('button', { name: 'Stage Conservative' })).toBeNull()
    expect(onStagePreset).toHaveBeenCalledWith({
      aggressiveness: 'conservative', kFactor: 0.8, aggressivenessAutoFollow: false,
    })
    expect(puts(fetchMock)).toHaveLength(0)
  })

  it('leaves Auto-follow out of a staged preset while it is off', () => {
    const onStagePreset = vi.fn()
    const props = { config: { aggressiveness: 'moderate' }, presets, onStagePreset }
    const fetchMock = stubSave().fetch
    render(<AggressivenessControl {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Conservative' }))
    expect(onStagePreset).toHaveBeenCalledWith({ aggressiveness: 'conservative', kFactor: 0.8 })
    expect(puts(fetchMock)).toHaveLength(0)
  })

  it('shows staged notice immediately when the active preset differs from baseline', () => {
    render(
      <AggressivenessControl
        config={{ aggressiveness: 'conservative', kFactor: 0.8 }}
        baseline={{ aggressiveness: 'moderate', kFactor: 0.6 }}
        presets={presets}
        onStagePreset={vi.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: /Conservative.*Staged/ })).toBeTruthy()
    expect(screen.getByText('Staged in draft. Click Save Configuration below to apply all changes together.')).toBeTruthy()
  })

  it('shows no warning when Auto-follow is off', () => {
    render(<AggressivenessControl config={{ aggressiveness: 'moderate' }} presets={presets} onStagePreset={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Conservative' }))
    expect(screen.queryByText(/turns Auto-follow off/)).toBeNull()
  })
})

describe('regime card badge', () => {
  it('shows the recommended level, and nothing when there is none', () => {
    const regime = { mode: 'HARVEST' }
    const macro = { mode: 'RANGING', score: 40 }
    const view = render(<CurrentRegimeCard regime={regime} healthMode="ACTIVE" macroEnabled macro={macro}
      aggressiveness={aggressivenessStatus({ recommendation: recommendation({ level: 'maximum' }) })} />)
    expect(within(view.container).getByText(/Maximum/)).toBeTruthy()
    view.rerender(<CurrentRegimeCard regime={regime} healthMode="ACTIVE" macroEnabled macro={macro}
      aggressiveness={aggressivenessStatus({ recommendation: recommendation({ level: null }) })} />)
    expect(view.container.textContent).not.toMatch(/Conservative|Moderate|Aggressive|Maximum/)
  })
})
