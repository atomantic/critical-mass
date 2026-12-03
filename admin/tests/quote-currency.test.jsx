import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import ConfigEditor from '../src/components/ConfigEditor'
import CostBasisRegime from '../src/components/CostBasisRegime'
import Overview from '../src/components/Overview'
import RiskLimitsPanel from '../src/components/regime/RiskLimitsPanel'
import LadderPanel from '../src/components/regime/LadderPanel'

vi.mock('../src/hooks/useTradeEvents', () => ({
  useMultiRegimeStatuses: () => ({ statuses: {}, connected: false }),
  useRegimeEvents: () => ({ status: null }),
}))
vi.mock('../src/lib/realtime', () => ({
  getRealtimeClient: () => ({ on: () => {}, off: () => {}, subscribe: () => {}, unsubscribe: () => {} }),
}))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div /> }))
vi.mock('../src/lib/routerContext', async (importOriginal) => ({ ...await importOriginal(), useNavigate: () => vi.fn() }))
vi.mock('../src/lib/router', () => ({ Link: ({ children }) => <div>{children}</div> }))

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each([['BTCUSD', 'USD'], ['BTC-USDC', 'USDC'], ['BTC_USDT', 'USDT']])('labels %s using its quote currency', async (pair, quote) => {
  vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, json: async () => {
    if (url.includes('preview-ladder')) return { success: true, preview: { levels: [{ price: 100, sizeUsdc: 10, assetQty: 0.1, distancePct: 1 }], levelCount: 1 } }
    if (url.includes('/config')) return { config: { productId: pair } }
    if (url.includes('/status')) return { status: { position: {} } }
    if (url.includes('/fills')) return { fills: [] }
    return {}
  } })))
  const config = render(<ConfigEditor config={{ productId: pair, regime: { enabled: true, entryMode: 'ladder' } }} strategy="regime" />)
  expect(screen.getByText(`Base Size (${quote})`)).toBeTruthy()
  expect(screen.getByText(`Max Deployed (${quote})`)).toBeTruthy()
  expect(config.container.textContent).toContain(`capped by Max Deployed and available ${quote}`)
  config.unmount()
  const cost = render(<CostBasisRegime exchange="gemini" pair={pair} />)
  expect(await screen.findByText(`${quote} Profit:`)).toBeTruthy()
  expect(cost.container.textContent).toContain(`${quote} profit from completed cycles`)
  cost.unmount()
  const risk = render(<RiskLimitsPanel quoteCurrency={quote} risk={{}} position={{}} config={{}} asset="BTC" />)
  expect(screen.getByText(quote, { exact: true })).toBeTruthy()
  risk.unmount()
  render(<LadderPanel quoteCurrency={quote} config={{}} status={{ isRunning: true, config: { entryMode: 'ladder' } }} exchange="gemini" pairQuery={`?pair=${pair}`} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
  expect(await screen.findByRole('columnheader', { name: `Size (${quote})` })).toBeTruthy()
})

it('keeps the ladder preview tied to saved settings and permits discarding before blur saves', async () => {
  let finishWrite
  const previews = []
  const writes = vi.fn()
  const props = {
    quoteCurrency: 'USD', exchange: 'gemini', pairQuery: '?pair=BTC-USD',
    status: { isRunning: true, config: { entryMode: 'ladder' } },
  }
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (options.method === 'PUT') {
      writes(JSON.parse(options.body))
      return new Promise(resolve => { finishWrite = resolve })
    }
    previews.push(url)
    return { ok: true, json: async () => ({
      success: true,
      preview: { levels: [{ price: 100, sizeUsdc: 10, assetQty: 0.1, distancePct: 1 }], levelCount: 1 },
    }) }
  }))
  const addToast = vi.fn()
  const { rerender } = render(<LadderPanel {...props} config={{ ladderMaxAthDropPct: 80 }} addToast={addToast} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
  await screen.findByRole('button', { name: 'Place 1 Order' })

  const field = screen.getByLabelText('ATH Drop %')
  rerender(<LadderPanel {...props} config={{ ladderMaxAthDropPct: 82 }} addToast={addToast} />)
  await waitFor(() => expect(previews).toHaveLength(2))
  expect(field.value).toBe('82')

  fireEvent.change(field, { target: { value: '85' } })
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
  const discard = screen.getByRole('button', { name: 'Discard' })
  fireEvent.blur(field, { relatedTarget: discard })
  fireEvent.click(discard)
  expect(writes).not.toHaveBeenCalled()
  expect(field.value).toBe('82')

  fireEvent.change(field, { target: { value: '86' } })
  fireEvent.blur(field)
  await waitFor(() => expect(writes).toHaveBeenCalledExactlyOnceWith({ ladderMaxAthDropPct: 86 }))
  expect(screen.getByRole('button', { name: 'Saving...' }).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: 'Place 1 Order' })).toBeNull()
  await act(async () => finishWrite({ ok: true, json: async () => ({ success: true }) }))
  expect(addToast).toHaveBeenCalledWith({ type: 'success', message: 'Settings saved.' })
  await screen.findByRole('button', { name: 'Place 1 Order' })
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
})

it('keeps mixed-fund overview quote totals and card suffixes distinct', async () => {
  const exchanges = ['BTCUSD', 'BTC-USDC', 'BTC_USDT'].map(pair => ({ name: 'gemini', pair, productId: pair }))
  vi.stubGlobal('fetch', vi.fn(async url => ({ ok: true, json: async () => url === '/api/exchanges'
    ? { exchanges }
    : { status: { position: { realizedPnL: 12, totalCostBasis: 100 }, market: { lastPrice: 100 }, apy: { elapsedDays: 30, depositedCapital: 100, estimatedDailyUsdc: 2, estimatedApy: 5 }, isRunning: true } }
  })))
  render(<Overview />)
  await screen.findAllByText('$12.00 USDT')
  for (const quote of ['USD', 'USDC', 'USDT']) {
    expect(screen.getAllByText(`$12.00 ${quote}`).length).toBe(2)
    expect(screen.getAllByText(`$2.00 ${quote}`).length).toBe(1)
    expect(screen.getAllByText(`$730.00 ${quote}`).length).toBe(2)
  }
})
