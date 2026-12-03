import React from 'react'
import { afterEach, expect, it } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import Providers from '../src/components/ai/Providers'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

afterEach(cleanup)

HTMLDialogElement.prototype.showModal ??= function () { this.open = true }

const button = name => screen.getByRole('button', { name, exact: true })
const change = (scope, label, value) => fireEvent.change(scope.getByLabelText(label), { target: { value } })

function stubProviders(routes, { providers = [], activeProvider = null, runs = [] } = {}) {
  return mockApi({
    'GET /api/providers': { providers, activeProvider },
    'GET /api/runs?limit=20': { runs },
    ...routes,
  })
}

async function expectApiWrite(api, method, path, fields) {
  const request = await waitFor(() => {
    const match = api.calls.find(call => call.method === method && new URL(call.url).pathname === path)
    expect(match).toBeDefined()
    return match
  })
  const body = await request.json()
  expect(body).toMatchObject({ type: 'api', ...fields })
  expect(body).not.toHaveProperty('command')
  expect(body).not.toHaveProperty('args')
}

it('creates API providers by default without exposing CLI fields or a CLI choice', async () => {
  const api = stubProviders({ 'POST /api/providers': {} })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))
  expect(dialog.getByText('API', { exact: true })).toBeTruthy()
  expect(dialog.queryByRole('option', { name: 'CLI' })).toBeNull()
  expect(dialog.queryByLabelText('Command *')).toBeNull()
  expect(dialog.queryByLabelText('Arguments (space-separated)')).toBeNull()
  change(dialog, 'Name *', 'Supported provider')
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await expectApiWrite(api, 'POST', '/api/providers', { endpoint: 'https://api.example.test/v1' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('marks legacy CLI providers unavailable and permits explicit API conversion or deletion', async () => {
  const api = stubProviders({
    'GET /api/runs/old-run/prompt': new Response('previous prompt'),
    'POST /api/providers/api/test': { success: true },
    'PUT /api/providers/legacy': {},
  }, {
    providers: [
      { id: 'legacy', name: 'Old CLI', type: 'cli', command: 'claude', args: ['--print'], enabled: true },
      { id: 'api', name: 'Working API', type: 'api', endpoint: 'https://api.example.test/v1', enabled: true },
    ],
    activeProvider: 'legacy',
    runs: [{ id: 'old-run', prompt: 'previous prompt', providerId: 'legacy', providerName: 'Old CLI',
      startTime: '2026-10-10T00:00:00.000Z', endTime: '2026-10-10T00:01:00.000Z', success: true }],
  })
  render(<Providers />)
  const legacy = within((await screen.findByRole('heading', { name: 'Old CLI' })).closest('.rounded-xl'))
  expect(legacy.getByRole('status').textContent).toMatch(/CLI providers are unsupported/)
  expect(legacy.queryByRole('button', { name: /^(Test|Enable|Disable|Set Default)$/ })).toBeNull()
  expect(legacy.getByRole('button', { name: 'Delete' })).toBeTruthy()

  fireEvent.click(button('Run Prompt'))
  const provider = screen.getByRole('combobox', { name: 'Select Provider' })
  expect(Array.from(provider.options, option => option.value)).toEqual(['', 'api'])
  expect(provider.value).toBe('')
  expect(button('Execute').disabled).toBe(true)
  fireEvent.click(button('Rerun'))
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Prompt' }).value).toBe('previous prompt'))
  expect(provider.value).toBe('')

  fireEvent.click(button('Test'))
  await waitFor(() => expect(api.calls.some(call => call.method === 'POST' && new URL(call.url).pathname === '/api/providers/api/test')).toBe(true))
  fireEvent.click(legacy.getByRole('button', { name: 'Edit' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))
  expect(dialog.getByText(/Enter an API endpoint and save to convert it/)).toBeTruthy()
  expect(dialog.queryByLabelText('Command *')).toBeNull()
  change(dialog, 'Endpoint *', 'https://converted.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
  await expectApiWrite(api, 'PUT', '/api/providers/legacy', { endpoint: 'https://converted.example.test/v1' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('filters unsupported CLI samples and only submits API sample providers', async () => {
  const api = stubProviders({
    'GET /api/providers/samples': { providers: [
      { id: 'legacy-sample', name: 'Legacy CLI sample', type: 'cli', command: 'claude' },
      { id: 'api-sample', name: 'Supported API sample', type: 'api', endpoint: 'https://api.example.test/v1' },
    ] },
    'POST /api/providers': {},
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Load Samples' }))
  await screen.findByText('Supported API sample')
  expect(screen.queryByText('Legacy CLI sample')).toBeNull()
  fireEvent.click(button('Add All (1)'))
  await expectApiWrite(api, 'POST', '/api/providers', { id: 'api-sample' })
  await waitFor(() => expect(screen.queryByText('Supported API sample')).toBeNull())
  expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(1)
})
