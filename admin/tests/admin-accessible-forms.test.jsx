import React from 'react'
import { afterEach, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import Providers from '../src/components/ai/Providers'
import TradeHistory from '../src/components/updown/TradeHistory'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

afterEach(cleanup)

HTMLDialogElement.prototype.showModal ??= function () { this.open = true }

const button = name => screen.getByRole('button', { name, exact: typeof name === 'string' })
const change = (scope, label, value) => fireEvent.change(scope.getByLabelText(label), { target: { value } })
const writes = ({ calls }) => calls.filter(call => call.method === 'POST')
const sampleOne = { id: 'sample-one', name: 'Sample One', enabled: true, type: 'api' }
const sampleTwo = { id: 'sample-two', name: 'Sample Two', enabled: true, type: 'api' }

function stubProviders(routes, providers = [], activeProvider = null) {
  return mockApi({
    'GET /api/providers': { providers, activeProvider },
    'GET /api/runs?limit=20': { runs: [] },
    ...routes,
  })
}

async function openProvider() {
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))
  change(dialog, 'Name *', 'Synthetic provider')
  change(dialog, 'Endpoint *', 'https://provider.example.test/v1')
  return dialog
}

async function loadSamples() {
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Load Samples' }))
  await screen.findByText('Sample One')
}

it('opens the prompt runner and executes the entered prompt with the selected provider', async () => {
  const api = stubProviders({ 'POST /api/runs': { runId: 'run-one' }, 'PUT /api/providers/active': undefined }, [
    { id: 'one', name: 'First', enabled: true, type: 'api' },
    { id: 'two', name: 'Second', enabled: true, type: 'api' },
  ], 'two')
  render(<Providers />)
  await screen.findByText('First')
  fireEvent.click(button('Run Prompt'))
  const provider = screen.getByRole('combobox', { name: 'Select Provider' })
  const prompt = screen.getByRole('textbox', { name: 'Prompt' })
  expect(provider.id).toBeTruthy()
  expect(prompt.id).toBeTruthy()
  expect(provider.id).not.toBe(prompt.id)
  await act(async () => { fireEvent.change(provider, { target: { value: 'one' } }) })
  expect(provider.value).toBe('one')
  fireEvent.change(prompt, { target: { value: 'Summarize this test fixture' } })
  expect(button('Execute').disabled).toBe(false)
  await act(async () => { fireEvent.click(button('Execute')) })
  expect(writes(api)).toHaveLength(1)
  expect(await writes(api)[0].json()).toEqual({ providerId: 'one', prompt: 'Summarize this test fixture' })
})

it('associates Available Models with the textarea and saves an unblurred model edit', async () => {
  const api = stubProviders({ 'POST /api/providers': new Response(null, { status: 201 }) })
  const dialog = await openProvider()
  const models = dialog.getByLabelText(/^Available Models/)
  expect(models.tagName).toBe('TEXTAREA')
  fireEvent.change(models, { target: { value: 'fast, capable' } })
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect((await writes(api)[0].json()).models).toEqual(['fast', 'capable'])
})

it('keeps a rejected provider draft open, reports the server error, and allows a successful retry', async () => {
  let rejectWrite = true
  stubProviders({ 'POST /api/providers': () => rejectWrite
    ? Response.json({ error: 'Provider configuration is invalid' }, { status: 400 })
    : new Response(null, { status: 201 }),
  })
  const dialog = await openProvider()
  const create = dialog.getByRole('button', { name: 'Create' })
  fireEvent.click(create)
  expect((await dialog.findByRole('alert')).textContent).toMatch(/Provider configuration is invalid/)
  expect(dialog.getByLabelText('Name *').value).toBe('Synthetic provider')
  expect(create.disabled).toBe(false)
  rejectWrite = false
  fireEvent.click(create)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('keeps the confirmed default when a provider selection is rejected', async () => {
  stubProviders({
    'PUT /api/providers/active': () => Response.json({ error: 'Provider settings are temporarily unavailable' }, { status: 503 }),
  }, [
    { id: 'one', name: 'First', enabled: true, type: 'api' },
    { id: 'two', name: 'Second', enabled: true, type: 'api' },
  ], 'one')
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Set Default' }))
  expect((await screen.findByRole('alert')).textContent).toMatch(/temporarily unavailable/)
  expect(screen.getAllByText('DEFAULT')).toHaveLength(1)
  const card = screen.getByRole('heading', { name: 'First' }).closest('.rounded-xl')
  expect(within(card).getByText('DEFAULT')).toBeTruthy()
})

it('retains the provider form after a network failure and ignores duplicate submits while pending', async () => {
  const pending = Promise.withResolvers()
  const api = stubProviders({ 'POST /api/providers': () => pending.promise })
  const dialog = await openProvider()
  const form = dialog.getByRole('button', { name: 'Create' }).form
  fireEvent.submit(form)
  fireEvent.submit(form)
  expect(writes(api)).toHaveLength(1)
  await act(async () => { pending.reject(new Error('Network unavailable')) })
  expect(dialog.getByRole('alert').textContent).toMatch(/Network unavailable/)
  expect(dialog.getByRole('button', { name: 'Create' }).disabled).toBe(false)
})

it('removes accepted sample providers from retry after a later Add All failure', async () => {
  const api = stubProviders({
    'GET /api/providers/samples': { providers: [sampleOne, sampleTwo] },
    'POST /api/providers': async request => (await request.json()).id === 'sample-two'
      ? Response.json({ error: 'Sample Two already exists' }, { status: 409 })
      : undefined,
  })
  await loadSamples()
  fireEvent.click(button('Add All (2)'))
  expect((await screen.findByRole('alert')).textContent).toMatch(/already exists/)
  expect(screen.getByText('Sample Two')).toBeTruthy()
  expect(screen.queryByText('Sample One')).toBeNull()
  expect(writes(api)).toHaveLength(2)
})

it('prevents Add All from racing an individual sample addition', async () => {
  const pending = Promise.withResolvers()
  const api = stubProviders({
    'GET /api/providers/samples': { providers: [sampleOne] },
    'POST /api/providers': () => pending.promise,
  })
  await loadSamples()
  fireEvent.click(button('Add'))
  expect(button('Add All (1)').disabled).toBe(true)
  fireEvent.click(button('Add All (1)'))
  expect(writes(api)).toHaveLength(1)
  await act(async () => { pending.resolve(undefined) })
  expect(screen.queryByText('Sample One')).toBeNull()
})

it('connects trade labels to unique controls and submits entered amount expressions', async () => {
  const api = mockApi({
    'GET /api/updown/trades': { success: true, items: [], total: 0 },
    'POST /api/updown/trades': {},
  })
  const first = render(<TradeHistory />)
  fireEvent.click(button('Add Trade'))
  const names = ['Date', 'Cost (Open)', 'Return (Close)', 'Note (optional)']
  const ids = names.map(name => screen.getByLabelText(name).id)
  expect(new Set(ids).size).toBe(names.length)
  expect(ids.every(Boolean)).toBe(true)
  for (const [name, value] of [['Date', '2026-09-20'], ['Cost (Open)', '200+300'], ['Return (Close)', '700'], ['Note (optional)', 'Regression fixture']]) {
    change(screen, name, value)
  }
  expect(names.map(name => screen.getByLabelText(name).id)).toEqual(ids)
  const second = render(<TradeHistory />)
  const other = within(second.container)
  fireEvent.click(other.getByRole('button', { name: 'Add Trade' }))
  expect(names.every(name => !ids.includes(other.getByLabelText(name).id))).toBe(true)
  await act(async () => { fireEvent.click(within(first.container).getByRole('button', { name: 'Save' })) })
  expect(await writes(api)[0].json()).toEqual({ date: '2026-09-20', cost: 500, returnAmount: 700, note: 'Regression fixture' })
})
