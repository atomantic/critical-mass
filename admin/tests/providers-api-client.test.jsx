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
  fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
  await vi.waitFor(() => {
    expect(screen.getByTestId('toast-live-assertive').textContent).toContain('endpoint is required; timeout must be positive')
  })
})

it('says a provider write may have been applied when the reply never arrived', async () => {
  stubProviders(() => { throw new TypeError('Failed to fetch') })
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/Failed to fetch.*may have reached the server/)
})

it('accepts a provider write that answers without a body', async () => {
  stubProviders(() => new Response(null, { status: 204 }))
  render(<AIProviders />)
  fireEvent.click(await screen.findByRole('button', { name: 'Disable' }))
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/providers/p1', expect.objectContaining({ method: 'PUT' })))
  expect(screen.getByTestId('toast-live-assertive').textContent).toBe('')
  expect(screen.queryAllByRole('alert').filter(el => el.dataset.testid !== 'toast-live-assertive')).toHaveLength(0)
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
