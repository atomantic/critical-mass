import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import AIProviders from '../src/components/ai/Providers'
import { jsonReply, mockApi } from './fixtures/vitestApi'



// jsdom does not implement opening native modal dialogs.

const reply = (status, body) => jsonReply(body, status)
const providers = { providers: [{ id: 'p1', name: 'Example API', type: 'api', enabled: true, endpoint: 'https://api.example.com' }], activeProvider: 'p1' }

const stubProviders = (write) => mockApi([
  'GET /api/providers',
  'PUT /api/providers/p1',
], async (url, init = {}) => {
  if (init.method && init.method !== 'GET') return write(url, init)
  if (url === '/api/providers') return reply(200, providers)
  return reply(200, {})
})

it('joins validation errors when a provider write is rejected', async () => {
  stubProviders(() => reply(400, { errors: ['endpoint is required', 'timeout must be positive'] }))
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable Example API' }))
  expect((await screen.findByRole('alert')).textContent).toBe('endpoint is required; timeout must be positive')
})

it('says a provider write may have been applied when the reply never arrived', async () => {
  stubProviders(() => { throw new TypeError('Failed to fetch') })
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable Example API' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/Failed to fetch.*may have reached the server/)
})

it('accepts a provider write that answers without a body', async () => {
  stubProviders(() => new Response(null, { status: 204 }))
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable Example API' }))
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/providers/p1', expect.objectContaining({ method: 'PUT' })))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('highlights Add Provider as primary and explains dependent AI features in the empty state', async () => {
  mockApi(['GET /api/providers'], async () => reply(200, { providers: [], activeProvider: null }))
  render(<AIProviders />)
  expect(await screen.findByText('No providers configured.')).toBeTruthy()
  expect(screen.getByText(/Sentinel AI classification/)).toBeTruthy()
  expect(screen.getByText(/UpDown Vision/)).toBeTruthy()

  const headerAdd = screen.getByRole('button', { name: 'Add Provider' })
  const loadSamples = screen.getByRole('button', { name: 'Load Samples' })
  const loadSampleProviders = screen.getByRole('button', { name: 'Load Sample Providers' })
  expect(headerAdd.className).toContain('bg-blue-600')
  expect(loadSamples.className).toContain('bg-gray-700')
  expect(loadSampleProviders.className).toContain('bg-gray-700')
})

function abortableDeferred(signal) {
  const deferred = Promise.withResolvers()
  const rejectAbort = () => deferred.reject(new DOMException('signal is aborted without reason', 'AbortError'))
  if (signal?.aborted) rejectAbort()
  else signal?.addEventListener('abort', rejectAbort, { once: true })
  return deferred
}

it('cancels in-flight provider tests without unhandled AbortError rejections and preserves newer spinner', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    const testDeferreds = []
    mockApi([
      'GET /api/providers',
      'POST /api/providers/p1/test',
      'PUT /api/providers/p1',
    ], (_url, init = {}) => {
      if (_url === '/api/providers') return Promise.resolve(reply(200, providers))
      if (_url === '/api/providers/p1/test') {
        const d = abortableDeferred(init.signal)
        testDeferreds.push(d)
        return d.promise
      }
      return Promise.resolve(reply(200, { success: true }))
    })

    const { unmount } = render(<AIProviders />)
    const testBtn = await screen.findByRole('button', { name: 'Test Example API' })

    // Re-click Test while first test is in flight -> first aborts cleanly without clearing second spinner
    fireEvent.click(testBtn)
    expect(testBtn.getAttribute('aria-busy')).toBe('true')
    // Button is aria-disabled while loading, so trigger another test via toggling Disable and then re-testing,
    // and also verify toggling Disable aborts cleanly and resets aria-busy
    fireEvent.click(screen.getByRole('button', { name: 'Disable Example API' }))
    await vi.waitFor(() => expect(testBtn.getAttribute('aria-busy')).toBeNull())

    // Start another test and unmount while in flight -> aborts cleanly
    fireEvent.click(testBtn)
    expect(testBtn.getAttribute('aria-busy')).toBe('true')
    unmount()

    await new Promise(resolve => setTimeout(resolve, 25))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

it('cancels in-flight provider probe on edit or submit without unhandled AbortError rejections', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    mockApi([
      'GET /api/providers',
      'POST /api/providers/probe',
      'PUT /api/providers/p1',
    ], (url, init = {}) => {
      if (url === '/api/providers') return Promise.resolve(reply(200, providers))
      if (url === '/api/providers/probe') return abortableDeferred(init.signal).promise
      return Promise.resolve(reply(200, { success: true }))
    })

    render(<AIProviders />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Example API' }))

    const probeBtn = await screen.findByRole('button', { name: 'Test & Load Models' })
    fireEvent.click(probeBtn)
    expect(probeBtn.getAttribute('aria-busy')).toBe('true')

    // Editing endpoint invalidates & aborts probe
    fireEvent.change(screen.getByLabelText(/Endpoint/), { target: { value: 'https://api2.example.com' } })
    await vi.waitFor(() => expect(probeBtn.getAttribute('aria-busy')).toBeNull())

    // Start probe again and submit form -> aborts probe cleanly
    fireEvent.click(probeBtn)
    expect(probeBtn.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /save changes|save provider|update|save/i }))

    await new Promise(resolve => setTimeout(resolve, 25))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

it('does not let a late-resolving aborted Test from a cleared owner clear a new Test spinner', async () => {
  let providerGetCount = 0
  const testDeferreds = []
  mockApi([
    'GET /api/providers',
    'POST /api/providers/p1/test',
    'POST /api/providers/p1/refresh-models',
  ], (url) => {
    if (url === '/api/providers') {
      providerGetCount += 1
      // Initial load succeeds; refresh triggered after refresh-models fails with 503; Retry succeeds
      if (providerGetCount === 2) return Promise.resolve(reply(503, { error: 'Temporary outage' }))
      return Promise.resolve(reply(200, providers))
    }
    if (url === '/api/providers/p1/refresh-models') {
      return Promise.resolve(reply(200, { success: true }))
    }
    if (url === '/api/providers/p1/test') {
      // Intentionally do NOT reject immediately on abort so we can settle test #1 late
      const deferred = Promise.withResolvers()
      testDeferreds.push(deferred)
      return deferred.promise
    }
    return Promise.resolve(reply(200, {}))
  })

  render(<AIProviders />)
  const testBtn = await screen.findByRole('button', { name: 'Test Example API' })

  // 1. Start Test #1 (owner1)
  fireEvent.click(testBtn)
  expect(testBtn.getAttribute('aria-busy')).toBe('true')
  expect(testDeferreds).toHaveLength(1)

  // 2. Refresh fails during Test -> RetryBanner appears
  fireEvent.click(screen.getByRole('button', { name: 'Refresh models for Example API' }))
  const retryBtn = await screen.findByRole('button', { name: 'Retry' })

  // 3. Clicking Retry calls invalidateAllProviderTests() (invalidates owner1 and clears testOwnersRef)
  fireEvent.click(retryBtn)
  await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull())
  expect(testBtn.getAttribute('aria-busy')).toBeNull()

  // 4. Start Test #2 on the same provider (creates owner2)
  fireEvent.click(testBtn)
  expect(testBtn.getAttribute('aria-busy')).toBe('true')
  expect(testDeferreds).toHaveLength(2)

  // 5. Older aborted transport (#1) resolves late -> MUST NOT clear owner2's pending testing state
  testDeferreds[0].resolve(reply(200, { success: true, version: 'stale-v1' }))
  await new Promise(resolve => setTimeout(resolve, 25))
  expect(testBtn.getAttribute('aria-busy')).toBe('true')
  expect(screen.queryByText(/stale-v1/)).toBeNull()

  // 6. Newer test (#2) resolves -> clears spinner and displays its result
  testDeferreds[1].resolve(reply(200, { success: true, version: 'fresh-v2' }))
  expect(await screen.findByText('Available (fresh-v2)')).toBeTruthy()
  expect(testBtn.getAttribute('aria-busy')).toBeNull()
})

