import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import AIProviders from '../src/components/ai/Providers'
import TradeHistory from '../src/components/updown/TradeHistory'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis'
import { mockApi, scorecardRoute } from './fixtures/vitestApi'



const ok = body => Response.json(body)
const unavailable = Response.json({}, { status: 503 })

it('AI Providers reports a failed providers read with Retry instead of "No providers configured"', async () => {
  let down = true
  mockApi(['GET /api/providers'], async url => {
    if (url === '/api/providers') return down ? unavailable : ok({ providers: [{ id: 'p1', name: 'Example API', type: 'api', enabled: true, endpoint: 'https://api.example.com' }], activeProvider: 'p1' })
    return ok({})
  })
  render(<AIProviders />)
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load providers: the server is temporarily unavailable. Wait a moment and try again.')
  expect(screen.queryByText('No providers configured.')).toBeNull()
  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Example API')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('AI Providers ignores a late providers response once a newer Retry read has answered', async () => {
  const reads = []
  mockApi(['GET /api/providers'], () => {
    const read = Promise.withResolvers()
    reads.push(read)
    return read.promise
  })
  const list = name => ok({ providers: [{ id: name, name, type: 'api', enabled: true, endpoint: 'https://api.example.com' }], activeProvider: null })
  render(<AIProviders />)
  await waitFor(() => expect(reads).toHaveLength(1))
  await act(async () => reads[0].resolve(unavailable))
  const retry = await screen.findByRole('button', { name: 'Retry' })

  fireEvent.click(retry)
  fireEvent.click(retry)
  await waitFor(() => expect(reads).toHaveLength(3))
  await act(async () => reads[2].resolve(list('Newer Provider')))
  expect(await screen.findByText('Newer Provider')).toBeTruthy()

  await act(async () => reads[1].resolve(list('Older Provider')))
  expect(screen.getByText('Newer Provider')).toBeTruthy()
  expect(screen.queryByText('Older Provider')).toBeNull()
})

it('AI Providers reports a failed sample read instead of "no samples available"', async () => {
  mockApi([
    'GET /api/providers',
    'GET /api/providers/samples',
  ], async url => {
    if (url === '/api/providers') return ok({ providers: [], activeProvider: null })
    if (url === '/api/providers/samples') throw new Error('offline')
    return ok({})
  })
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Load Sample Providers' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load sample providers: the server is unreachable.')
  expect(screen.queryByText('No supported API sample providers are available.')).toBeNull()
})

it('trade history shows a failed read as an error, not "No trades recorded yet", and recovers on Retry', async () => {
  let down = true
  mockApi(['GET /api/updown/trades?order=desc&limit=50&offset=0'], async () => down
    ? Response.json({ error: 'Trade ledger unavailable' }, { status: 500 })
    : ok({ success: true, items: [{ id: 1, date: '2026-09-09', cost: 500, returnAmount: 600, pnl: 100 }], summary: null }))
  render(<TradeHistory />)
  expect((await screen.findByRole('alert')).textContent).toContain('Trade ledger unavailable')
  expect(screen.queryByText('No trades recorded yet')).toBeNull()
  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('button', { name: /Edit trade from/ })).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('scorecard analysis keeps the newest range when an older range response lands last', async () => {
  const pending = []
  mockApi([scorecardRoute(30), scorecardRoute(7)], (url, { signal } = {}) => new Promise((resolve, reject) => {
    pending.push({ url, resolve })
    signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  }))
  const analysis = predictions => ({ summary: { predictions, outcomes: 0 }, failurePatterns: [] })
  render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)
  fireEvent.click(screen.getByRole('button', { name: '30d' }))
  const [sevenDay, thirtyDay] = pending
  await act(async () => { thirtyDay.resolve(ok(analysis(30))) })
  await act(async () => { sevenDay.resolve(ok(analysis(7))) })
  expect(await screen.findByText('30')).toBeTruthy()
  expect(screen.queryByText('7')).toBeNull()
})

it('scorecard analysis shows a failed read as an error with Retry, not "No scorecard data"', async () => {
  mockApi([scorecardRoute(7)], async () => Response.json({ error: 'Scorecard data is rebuilding' }, { status: 503 }))
  render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)
  expect((await screen.findByRole('alert')).textContent).toContain('Scorecard data is rebuilding')
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByText('No scorecard data found for this date range.')).toBeNull()
})

it('AI Providers disables Load Samples while a sample read is in flight instead of firing duplicate requests', async () => {
  const samples = []
  mockApi([
    'GET /api/providers',
    'GET /api/providers/samples',
  ], url => {
    if (url === '/api/providers') return Promise.resolve(ok({ providers: [], activeProvider: null }))
    const { promise, resolve } = Promise.withResolvers()
    samples.push(resolve)
    return promise
  })
  render(<AIProviders />)
  const load = await screen.findByRole('button', { name: 'Load Samples' })
  fireEvent.click(load)
  expect(load.getAttribute('aria-disabled')).toBe('true')
  expect(load.getAttribute('aria-busy')).toBe('true')
  fireEvent.click(load)
  expect(samples).toHaveLength(1)
  await act(async () => { samples[0](ok({ providers: [{ id: 's1', name: 'Newer Sample', type: 'api', endpoint: 'https://api.example.com' }] })) })
  expect(screen.getByText('Newer Sample')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})
