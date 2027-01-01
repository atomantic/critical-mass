import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import { renderFundConfig } from './fixtures/renderFundConfig'
import Overview from '../src/components/Overview'
import RiskLimitsPanel from '../src/components/regime/RiskLimitsPanel'
import LadderPanel from '../src/components/regime/LadderPanel'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div /> }))
vi.mock('../src/lib/routerContext', async (importOriginal) => ({ ...await importOriginal(), useNavigate: () => vi.fn() }))
vi.mock('../src/lib/router', () => ({ Link: ({ children }) => <div>{children}</div> }))


it.each([['BTCUSD', 'USD'], ['BTC-USDC', 'USDC'], ['BTC_USDT', 'USDT']])('labels %s using its quote currency', async (pair, quote) => {
  mockApi([
    'GET /api/gemini/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/gemini/regime/fills/cycles?pair=BTCUSD',
    'GET /api/gemini/regime/fills/cycles?pair=BTC_USDT',
    'GET /api/gemini/regime/preview-ladder?pair=BTC-USDC',
    'GET /api/gemini/regime/preview-ladder?pair=BTCUSD',
    'GET /api/gemini/regime/preview-ladder?pair=BTC_USDT',
    'GET /api/gemini/regime/status?pair=BTC-USDC',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/gemini/regime/status?pair=BTC_USDT',
    'GET /api/presets/aggressiveness',
  ], async url => {
    if (url.includes('preview-ladder')) return { success: true, preview: { levels: [{ price: 100, sizeUsdc: 10, assetQty: 0.1, distancePct: 1 }], levelCount: 1 } }
    if (url.includes('/status')) return { status: { position: {} } }
    if (url.includes('/fills')) return { fills: [] }
    return {}
  })
  const config = await renderFundConfig(render, { productId: pair, regime: { enabled: true, entryMode: 'ladder' } })
  expect(screen.getByText(`Base Size (${quote})`)).toBeTruthy()
  expect(screen.getByText(`Max Deployed (${quote})`)).toBeTruthy()
  expect(config.container.textContent).toContain(`capped by Max Deployed and available ${quote}`)
  config.unmount()
  const risk = render(<RiskLimitsPanel quoteCurrency={quote} risk={{}} position={{}} config={{}} asset="BTC" />)
  expect(screen.getByText(quote, { exact: true })).toBeTruthy()
  risk.unmount()
  render(<LadderPanel quoteCurrency={quote} config={{}} status={{ isRunning: true, config: { entryMode: 'ladder' } }} exchange="gemini" pairQuery={`?pair=${pair}`} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
  expect(await screen.findByRole('columnheader', { name: `Size (${quote})` })).toBeTruthy()
})

it('keeps the ladder preview tied to saved settings and permits discarding before explicit save', async () => {
  let finishWrite
  const previews = []
  const writes = vi.fn()
  const props = {
    quoteCurrency: 'USD', exchange: 'gemini', pairQuery: '?pair=BTC-USD',
    status: { isRunning: true, config: { entryMode: 'ladder' } },
  }
  mockApi(['GET /api/gemini/regime/preview-ladder?pair=BTC-USD', 'PUT /api/gemini/config?pair=BTC-USD'], async (url, options) => {
    if (options.method === 'PUT') {
      writes(JSON.parse(options.body))
      const { promise, resolve } = Promise.withResolvers()
      finishWrite = resolve
      return promise
    }
    previews.push(url)
    return Response.json({
      success: true,
      preview: { levels: [{ price: 100, sizeUsdc: 10, assetQty: 0.1, distancePct: 1 }], levelCount: 1 },
    })
  })
  const addToast = vi.fn()
  const { rerender } = render(<LadderPanel {...props} config={{ ladderMaxAthDropPct: 80 }} addToast={addToast} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rebuild Ladder' }))
  await screen.findByRole('button', { name: 'Place 1 Order' })

  const field = screen.getByLabelText('ATH Drop %')
  rerender(<LadderPanel {...props} config={{ ladderMaxAthDropPct: 82 }} addToast={addToast} />)
  expect(screen.queryByRole('button', { name: 'Place 1 Order' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Preview' }))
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
  expect(writes).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(writes).toHaveBeenCalledExactlyOnceWith({ regime: { ladderMaxAthDropPct: 86 } }))
  const saveBtn = screen.getByRole('button', { name: 'Save' })
  expect(saveBtn.getAttribute('aria-disabled')).toBe('true')
  expect(saveBtn.getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByRole('button', { name: 'Place 1 Order' })).toBeNull()
  await act(async () => finishWrite(Response.json({ success: true, applied: true })))
  expect(addToast).toHaveBeenCalledWith({ type: 'success', message: 'Settings saved.' })
  await screen.findByRole('button', { name: 'Place 1 Order' })
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
})

it('keeps mixed-fund overview quote totals and card suffixes distinct', async () => {
  const exchanges = ['BTCUSD', 'BTC-USDC', 'BTC_USDT'].map(pair => ({ name: 'gemini', pair, productId: pair }))
  mockApi([
    'GET /api/gemini/regime/status?pair=BTC-USDC',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/gemini/regime/status?pair=BTC_USDT',
  ], async () => Response.json({ status: { position: { realizedPnL: 12, totalCostBasis: 100 }, market: { lastPrice: 100 }, apy: { elapsedDays: 30, capitalBasis: 100, realizedReturn: 12, totalReturn: 12, estimatedDailyUsdc: 2, estimatedApy: 5 }, isRunning: true } }))
  render(<Overview funds={exchanges} fundsLoaded refreshFunds={async () => exchanges} />)
  await screen.findAllByText('$12.00 USDT')
  for (const quote of ['USD', 'USDC', 'USDT']) {
    expect(screen.getAllByText(`$12.00 ${quote}`).length).toBe(2)
    expect(screen.getAllByText(`$2.00 ${quote}`).length).toBe(1)
    expect(screen.getAllByText(`$730.00 ${quote}`).length).toBe(2)
  }
})

it('omits $ for non-USD quote pairs in Overview and RiskLimitsPanel and keeps awaiting APY neutral gray', async () => {
  const exchanges = [{ name: 'coinbase', pair: 'BTC-EUR', productId: 'BTC-EUR' }]
  mockApi(['GET /api/coinbase/regime/status?pair=BTC-EUR'], async () => Response.json({
    status: {
      position: { realizedPnL: 12, totalCostBasis: 100 },
      market: { lastPrice: 100 },
      apy: { elapsedDays: 0.2, projectionReady: false, capitalBasis: 100, realizedReturn: 12, totalReturn: 12, estimatedDailyUsdc: 2, estimatedApy: 0 },
      isRunning: true,
    },
  }))
  const { unmount } = render(<Overview funds={exchanges} fundsLoaded refreshFunds={async () => exchanges} />)
  expect((await screen.findAllByText('12.00 EUR')).length).toBe(2)
  expect(screen.queryByText('$12.00 EUR')).toBeNull()
  const weightedApyValue = screen.getByText('Deposit-weighted total-return APY').nextElementSibling
  expect(weightedApyValue.textContent).toBe('—')
  expect(weightedApyValue.className).toContain('text-gray-400')
  expect(weightedApyValue.className).not.toContain('text-green-400')
  const cardApyValue = screen.getByText('Awaiting 24h')
  expect(cardApyValue.className).toContain('text-gray-400')
  unmount()

  render(<RiskLimitsPanel quoteCurrency="EUR" risk={{}} position={{ totalCostBasis: 250 }} config={{ maxUsdcDeployed: 1000 }} asset="BTC" />)
  expect(screen.getByText('250.00')).toBeTruthy()
  expect(screen.getByText('/ 1000 EUR')).toBeTruthy()
  expect(screen.queryByText(/\$1000/)).toBeNull()
})
