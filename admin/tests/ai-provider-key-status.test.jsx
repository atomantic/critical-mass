import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import AIProviders from '../src/components/ai/Providers'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const providers = {
  providers: [
    { id: 'keyed', name: 'Keyed API', type: 'api', enabled: true, endpoint: 'https://api.example.com', apiKey: 'REDACTED' },
    { id: 'nokey', name: 'Bare API', type: 'api', enabled: true, endpoint: 'https://api.bare.example.com', apiKey: '' },
    { id: 'local', name: 'Local Ollama', type: 'api', enabled: true, endpoint: 'http://localhost:11434', apiKey: '' },
    { id: 'loop', name: 'Loopback LM Studio', type: 'api', enabled: true, endpoint: 'http://127.0.0.2:1234', apiKey: '' },
  ],
  activeProvider: 'keyed',
}

it('marks a hosted provider with no key, and not a local one that needs none', async () => {
  mockApi(['GET /api/providers'], async () => jsonReply(providers))
  render(<AIProviders />)
  const bare = (await screen.findByRole('heading', { name: 'Bare API' })).closest('div.bg-gray-800')
  expect(bare.textContent).toContain('No key')
  const keyed = screen.getByRole('heading', { name: 'Keyed API' }).closest('div.bg-gray-800')
  expect(keyed.textContent).not.toContain('No key')
  const local = screen.getByRole('heading', { name: 'Local Ollama' }).closest('div.bg-gray-800')
  expect(local.textContent).not.toContain('No key')
  const loopback = screen.getByRole('heading', { name: 'Loopback LM Studio' }).closest('div.bg-gray-800')
  expect(loopback.textContent).not.toContain('No key')
})

it('confirms a successful model refresh with a toast', async () => {
  mockApi([
    'GET /api/providers',
    'POST /api/providers/keyed/refresh-models',
  ], async (url, init = {}) => {
    if (init.method === 'POST') return jsonReply({ success: true, models: ['m1'] })
    return jsonReply(providers)
  })
  render(<AIProviders />)
  const keyed = (await screen.findByRole('heading', { name: 'Keyed API' })).closest('div.bg-gray-800')
  fireEvent.click(Array.from(keyed.querySelectorAll('button')).find(b => b.textContent === 'Refresh'))
  expect(await screen.findByText('Keyed API models refreshed.')).toBeTruthy()
})
