import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import Providers from '../src/components/ai/Providers'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'



const button = name => screen.getByRole('button', { name, exact: true })
const change = (scope, label, value) => fireEvent.change(scope.getByLabelText(label), { target: { value } })

function stubProviders(routes, { providers = [], activeProvider = null } = {}) {
  return mockApi({
    'GET /api/providers': { providers, activeProvider },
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
  expect(dialog.queryByText('Type', { exact: true })).toBeNull()
  expect(dialog.queryByRole('option', { name: 'CLI' })).toBeNull()
  expect(dialog.queryByLabelText('Command *')).toBeNull()
  expect(dialog.queryByLabelText('Arguments (space-separated)')).toBeNull()
  change(dialog, 'Name *', 'Supported provider')
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await expectApiWrite(api, 'POST', '/api/providers', { endpoint: 'https://api.example.test/v1', timeout: 300000 })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('blocks a timeout outside 1 s to 10 min with an inline error and sends no request', async () => {
  const api = stubProviders({ 'POST /api/providers': {} })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))
  change(dialog, 'Name *', 'Too slow')
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  fireEvent.change(dialog.getByLabelText('Timeout unit'), { target: { value: 's' } })
  change(dialog, 'Timeout', '0')
  expect(dialog.getByText('Enter a duration from 1 s to 10 min.')).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(dialog.getByLabelText('Timeout').getAttribute('aria-invalid')).toBe('true'))
  expect(api.calls.some(call => call.method === 'POST' && new URL(call.url).pathname === '/api/providers')).toBe(false)

  fireEvent.change(dialog.getByLabelText('Timeout unit'), { target: { value: 'min' } })
  change(dialog, 'Timeout', '11')
  expect(dialog.getByText('Enter a duration from 1 s to 10 min.')).toBeTruthy()
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  expect(api.calls.some(call => call.method === 'POST' && new URL(call.url).pathname === '/api/providers')).toBe(false)

  change(dialog, 'Timeout', '10')
  expect(dialog.queryByText('Enter a duration from 1 s to 10 min.')).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await expectApiWrite(api, 'POST', '/api/providers', { timeout: 600000 })
})

it('describes the timeout range and the Default Model role on the form', async () => {
  stubProviders({})
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))
  expect(dialog.getByText('Used for UpDown screenshot analysis (1 s–10 min).')).toBeTruthy()
  expect(dialog.getByText('Required for Sentinel AI classification; default fallback for UpDown Vision.')).toBeTruthy()
})

it('shows the default timeout as 5 min and saves a 90 s entry as 90000 milliseconds', async () => {
  const api = stubProviders({ 'POST /api/providers': {} })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))
  expect(dialog.getByLabelText('Timeout').value).toBe('5')
  expect(dialog.getByLabelText('Timeout unit').value).toBe('min')
  fireEvent.change(dialog.getByLabelText('Timeout unit'), { target: { value: 's' } })
  change(dialog, 'Timeout', '90')
  change(dialog, 'Name *', 'Slow provider')
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await expectApiWrite(api, 'POST', '/api/providers', { timeout: 90000 })
})

it('marks legacy CLI providers unavailable and permits explicit API conversion or deletion', async () => {
  const api = stubProviders({
    'POST /api/providers/api/test': { success: true },
    'PUT /api/providers/legacy': {},
  }, {
    providers: [
      { id: 'legacy', name: 'Old CLI', type: 'cli', command: 'claude', args: ['--print'], enabled: true },
      { id: 'api', name: 'Working API', type: 'api', endpoint: 'https://api.example.test/v1', enabled: true },
    ],
    activeProvider: 'legacy',
  })
  render(<Providers />)
  const legacy = within((await screen.findByRole('heading', { name: 'Old CLI' })).closest('.rounded-lg'))
  expect(legacy.getByRole('status').textContent).toMatch(/CLI providers are unsupported/)
  expect(legacy.queryByRole('button', { name: /^(Test|Enable|Disable|Set Default)( |$)/ })).toBeNull()
  expect(legacy.getByRole('button', { name: 'Delete Old CLI' })).toBeTruthy()

  fireEvent.click(button('Test Working API'))
  await waitFor(() => expect(api.calls.some(call => call.method === 'POST' && new URL(call.url).pathname === '/api/providers/api/test')).toBe(true))
  fireEvent.click(legacy.getByRole('button', { name: 'Edit Old CLI' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))
  expect(dialog.getByText(/Enter an API endpoint and save to convert it/)).toBeTruthy()
  expect(dialog.queryByLabelText('Command *')).toBeNull()
  change(dialog, 'Endpoint *', 'https://converted.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
  await expectApiWrite(api, 'PUT', '/api/providers/legacy', { endpoint: 'https://converted.example.test/v1' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('shows DEFAULT only on an enabled provider', async () => {
  const provider = { type: 'api', endpoint: 'https://api.example.test/v1' }
  stubProviders({}, {
    providers: [{ ...provider, id: 'off', name: 'Disabled default', enabled: false }],
    activeProvider: 'off',
  })
  render(<Providers />)
  await screen.findByRole('heading', { name: 'Disabled default' })
  expect(screen.queryByText('DEFAULT')).toBeNull()
  expect(screen.getByText('DISABLED')).toBeTruthy()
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

it('locks the ProviderForm modal against Cancel and Escape while saving', async () => {
  let resolveSave
  stubProviders({
    'POST /api/providers': () => {
      const { promise, resolve } = Promise.withResolvers()
      resolveSave = () => resolve(Response.json({}))
      return promise
    },
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialogEl = screen.getByRole('dialog', { name: 'Add Provider' })
  const dialog = within(dialogEl)
  change(dialog, 'Name *', 'Slow provider')
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))

  await waitFor(() => {
    const createBtn = dialog.getByRole('button', { name: 'Create' })
    expect(createBtn.getAttribute('aria-disabled')).toBe('true')
    expect(createBtn.getAttribute('aria-busy')).toBe('true')
  })
  expect(dialog.getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  const cancelEvent = new Event('cancel', { cancelable: true })
  dialogEl.dispatchEvent(cancelEvent)
  expect(cancelEvent.defaultPrevented).toBe(true)

  resolveSave()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('clears the redacted API key and prompts for a new one when editing a keyed provider to a new origin', async () => {
  const api = stubProviders({
    'PUT /api/providers/keyed': {},
  }, {
    providers: [
      { id: 'keyed', name: 'Keyed API', type: 'api', endpoint: 'https://api.example.test/v1', apiKey: '[REDACTED]', enabled: true },
    ],
    activeProvider: 'keyed',
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: /^Edit / }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))
  const apiKeyInput = dialog.getByLabelText('API Key')

  // Same-origin path change keeps [REDACTED] and shows no origin-change prompt.
  expect(apiKeyInput.value).toBe('[REDACTED]')
  change(dialog, 'Endpoint *', 'https://api.example.test/v2')
  expect(apiKeyInput.value).toBe('[REDACTED]')
  expect(dialog.queryByText(/Endpoint origin changed/)).toBeNull()

  // Changing to a different origin clears [REDACTED] and displays the prompt.
  change(dialog, 'Endpoint *', 'https://other.example.test/v1')
  expect(apiKeyInput.value).toBe('')
  expect(dialog.getByText(/Endpoint origin changed/)).toBeTruthy()

  // Reverting to the original origin before typing restores [REDACTED].
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  expect(apiKeyInput.value).toBe('[REDACTED]')
  expect(dialog.queryByText(/Endpoint origin changed/)).toBeNull()

  // Changing origin again and saving with an explicit empty key submits apiKey: "".
  change(dialog, 'Endpoint *', 'http://localhost:11434/v1')
  expect(apiKeyInput.value).toBe('')
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
  await expectApiWrite(api, 'PUT', '/api/providers/keyed', {
    endpoint: 'http://localhost:11434/v1',
    apiKey: '',
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('prompts for a new API key when the stored endpoint of a keyed provider cannot be parsed', async () => {
  const api = stubProviders({
    'PUT /api/providers/keyed': {},
  }, {
    providers: [
      { id: 'keyed', name: 'Keyed API', type: 'api', endpoint: 'not a URL', apiKey: '[REDACTED]', enabled: true },
    ],
    activeProvider: 'keyed',
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: /^Edit / }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))
  const apiKeyInput = dialog.getByLabelText('API Key')
  expect(apiKeyInput.value).toBe('[REDACTED]')

  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  expect(apiKeyInput.value).toBe('')
  expect(dialog.getByText(/Endpoint origin changed/)).toBeTruthy()

  change(dialog, 'API Key', 'sk-new-host-key')
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
  await expectApiWrite(api, 'PUT', '/api/providers/keyed', {
    endpoint: 'https://api.example.test/v1',
    apiKey: 'sk-new-host-key',
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('closes an unmodified ProviderForm immediately and prompts on Escape or backdrop click when dirty', async () => {
  stubProviders({})
  render(<Providers />)

  // Unmodified: backdrop click closes immediately
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  fireEvent.click(screen.getByRole('dialog', { name: 'Add Provider' }))
  expect(screen.queryByRole('dialog')).toBeNull()

  // Reopen and type into Name
  fireEvent.click(screen.getByRole('button', { name: 'Add Provider' }))
  const dialogEl = screen.getByRole('dialog', { name: 'Add Provider' })
  const dialog = within(dialogEl)
  change(dialog, 'Name *', 'Unsaved provider')

  // Escape prompts before closing
  const cancelEvent = new Event('cancel', { cancelable: true })
  dialogEl.dispatchEvent(cancelEvent)
  expect(cancelEvent.defaultPrevented).toBe(true)
  expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()

  // Keep Editing preserves input
  fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
  expect(dialog.getByLabelText('Name *').value).toBe('Unsaved provider')

  // Backdrop click prompts, and Discard Changes closes
  fireEvent.click(dialogEl)
  expect(screen.getByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Discard Changes' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows a default model missing from the model list and allows clearing it to None', async () => {
  const api = stubProviders({ 'PUT /api/providers/stale': {} }, {
    providers: [
      { id: 'stale', name: 'Refreshed API', type: 'api', endpoint: 'https://api.example.test/v1', models: ['new-model'], defaultModel: 'old-model', enabled: true },
    ],
    activeProvider: 'stale',
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: /^Edit / }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))
  const select = dialog.getByLabelText('Default Model')
  expect(select.value).toBe('old-model')
  expect(within(select).getByRole('option', { name: 'old-model (not in model list)' })).toBeTruthy()

  change(dialog, 'Default Model', '')
  expect(select.value).toBe('')
  fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
  await expectApiWrite(api, 'PUT', '/api/providers/stale', { defaultModel: '' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('probes credentials inline, populates models and default dropdown, and saves in one pass', async () => {
  const api = stubProviders({
    'POST /api/providers/probe': {
      success: true,
      endpoint: 'https://api.openai.com/v1',
      models: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
      error: null,
    },
    'POST /api/providers': {},
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))

  expect(dialog.queryByText(/Use Refresh after saving/)).toBeNull()
  const testButton = dialog.getByRole('button', { name: 'Test & Load Models' })
  expect(testButton.disabled).toBe(true)

  change(dialog, 'Name *', 'OpenAI')
  change(dialog, 'Endpoint *', 'https://api.openai.com/v1')
  change(dialog, 'API Key', 'sk-live-test')
  expect(testButton.disabled).toBe(false)

  fireEvent.click(testButton)
  expect(await dialog.findByText('Connected — 3 models loaded')).toBeTruthy()
  expect(dialog.getByLabelText('Available Models').value).toBe('gpt-4o, gpt-4o-mini, o3-mini')

  const defaultSelect = dialog.getByLabelText('Default Model')
  expect(defaultSelect.tagName).toBe('SELECT')
  expect(defaultSelect.value).toBe('gpt-4o')

  change(dialog, 'Default Model', 'gpt-4o-mini')
  fireEvent.click(dialog.getByRole('button', { name: 'Create' }))
  await expectApiWrite(api, 'POST', '/api/providers', {
    name: 'OpenAI',
    endpoint: 'https://api.openai.com/v1',
    apiKey: 'sk-live-test',
    models: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
    defaultModel: 'gpt-4o-mini',
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

it('shows inline probe errors without closing the modal and clears prior probe results when changing origin during edit', async () => {
  const api = stubProviders({
    'POST /api/providers/probe': async (request) => {
      const body = await request.json()
      if (body.endpoint.includes('bad.example.test')) {
        return Response.json({ success: false, endpoint: body.endpoint, models: [], error: 'API not reachable: HTTP 401' })
      }
      return Response.json({ success: true, endpoint: body.endpoint, models: ['m1'], error: null })
    },
  }, {
    providers: [
      { id: 'keyed', name: 'Keyed API', type: 'api', endpoint: 'https://api.example.test/v1', apiKey: '[REDACTED]', enabled: true },
    ],
    activeProvider: 'keyed',
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: /^Edit / }))
  const dialog = within(screen.getByRole('dialog', { name: 'Edit Provider' }))

  // Initial same-origin probe succeeds and sends providerId + [REDACTED].
  fireEvent.click(dialog.getByRole('button', { name: 'Test & Load Models' }))
  expect(await dialog.findByText('Connected — 1 model loaded')).toBeTruthy()
  const firstProbe = api.calls.find(call => call.method === 'POST' && new URL(call.url).pathname === '/api/providers/probe')
  expect(await firstProbe.json()).toEqual({
    endpoint: 'https://api.example.test/v1',
    apiKey: '[REDACTED]',
    providerId: 'keyed',
  })

  // Changing endpoint origin clears prior probe result and clears [REDACTED].
  change(dialog, 'Endpoint *', 'https://bad.example.test/v1')
  expect(dialog.queryByText('Connected — 1 model loaded')).toBeNull()
  expect(dialog.getByLabelText('API Key').value).toBe('')
  expect(dialog.getByText(/Endpoint origin changed/)).toBeTruthy()

  // Probing with explicit key reports failure inline without closing the modal.
  fireEvent.click(dialog.getByRole('button', { name: 'Test & Load Models' }))
  expect(await dialog.findByText('API not reachable: HTTP 401')).toBeTruthy()
  expect(screen.getByRole('dialog', { name: 'Edit Provider' })).toBeTruthy()
})

it('shows a readable inline probe failure when the server returns no JSON error', async () => {
  stubProviders({
    'POST /api/providers/probe': () => new Response('<html>Gateway timeout</html>', { status: 504 }),
  })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))
  change(dialog, 'Endpoint *', 'https://api.example.test/v1')
  fireEvent.click(dialog.getByRole('button', { name: 'Test & Load Models' }))
  expect(await dialog.findByText(/may have been applied; refresh status.*before retrying/i)).toBeTruthy()
  expect(screen.getByRole('dialog', { name: 'Add Provider' })).toBeTruthy()
})

const deleteApi = (id, name, enabled = true) => ({ id, name, type: 'api', endpoint: 'https://api.example.test/v1', enabled })
const deleteCli = (id, name) => ({ id, name, type: 'cli', command: 'claude', args: ['--print'], enabled: true })
const STOP = "Sentinel AI classification and UpDown Vision will stop until another enabled API provider is set up. This can't be undone."
const NEED = "Sentinel AI classification and UpDown Vision need an enabled API provider to run. This can't be undone."

it.each([
  {
    case: 'default with another enabled API provider remaining',
    providers: [deleteApi('primary', 'Primary'), deleteApi('backup', 'Backup')],
    activeProvider: 'primary', target: 'Primary',
    expected: "This is your default provider. Removing Primary deletes its saved settings and any API key from Critical Mass, and another enabled API provider will become the default. This can't be undone.",
  },
  {
    case: 'default with no other enabled API provider',
    providers: [deleteApi('primary', 'Primary'), deleteApi('spare', 'Spare', false)],
    activeProvider: 'primary', target: 'Primary',
    expected: `This is your default provider. Removing Primary deletes its saved settings and any API key from Critical Mass. ${STOP}`,
  },
  {
    case: 'disabled default while another enabled API provider remains',
    providers: [deleteApi('old', 'Old', false), deleteApi('other', 'Other')],
    activeProvider: 'old', target: 'Old',
    expected: "This is your default provider. Removing Old deletes its saved settings and any API key from Critical Mass, and another enabled API provider will become the default. This can't be undone.",
  },
  {
    case: 'disabled default with no enabled API provider left',
    providers: [deleteApi('old', 'Old', false)],
    activeProvider: 'old', target: 'Old',
    expected: `This is your default provider. Removing Old deletes its saved settings and any API key from Critical Mass. ${NEED}`,
  },
  {
    case: 'non-default that is the last enabled API provider',
    providers: [deleteApi('primary', 'Primary', false), deleteApi('only', 'Only')],
    activeProvider: 'primary', target: 'Only',
    expected: `This removes Only and any saved API key from Critical Mass. ${STOP}`,
  },
  {
    case: 'non-default with another enabled API provider remaining',
    providers: [deleteApi('primary', 'Primary'), deleteApi('extra', 'Extra')],
    activeProvider: 'primary', target: 'Extra',
    expected: "This removes Extra and any saved API key from Critical Mass. Your default provider is unchanged. This can't be undone.",
  },
  {
    case: 'legacy CLI non-default',
    providers: [deleteApi('primary', 'Primary'), deleteCli('legacy', 'Legacy CLI')],
    activeProvider: 'primary', target: 'Legacy CLI',
    expected: "This removes Legacy CLI and any saved API key from Critical Mass. Your default provider is unchanged. This can't be undone.",
  },
])('confirms delete copy for $case', async ({ providers, activeProvider, target, expected }) => {
  stubProviders({}, { providers, activeProvider })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: `Delete ${target}` }))
  const dialog = within(screen.getByRole('dialog', { name: `Delete provider "${target}"?` }))
  expect(dialog.getByText(expected)).toBeTruthy()
})

it('renders ProviderModal with sticky header and footer slots and binds the submit button to the form', async () => {
  const api = stubProviders({ 'POST /api/providers': {} })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialogEl = screen.getByRole('dialog', { name: 'Add Provider' })
  const dialog = within(dialogEl)

  // ModalDialog slotted layout: m-auto + overflow-hidden flex-col with sticky header, scrollable body, sticky footer
  expect(dialogEl.className).toContain('m-auto')
  expect(dialogEl.className).toContain('overflow-hidden')
  const wrapper = dialogEl.firstElementChild
  expect(wrapper.children).toHaveLength(3)
  expect(wrapper.children[0].className).toContain('shrink-0')
  expect(wrapper.children[1].className).toContain('overflow-y-auto')
  expect(wrapper.children[2].className).toContain('shrink-0')

  const form = dialogEl.querySelector('form')
  expect(form?.id).toBeTruthy()
  const createBtn = dialog.getByRole('button', { name: 'Create' })
  expect(createBtn.getAttribute('form')).toBe(form.id)
  expect(wrapper.children[2].contains(createBtn)).toBe(true)

  // Direct form submit (Enter key path) works identically to clicking Create
  change(dialog, 'Name *', 'Enter Provider')
  change(dialog, 'Endpoint *', 'https://enter.example.test/v1')
  fireEvent.submit(form)
  await expectApiWrite(api, 'POST', '/api/providers', {
    name: 'Enter Provider',
    endpoint: 'https://enter.example.test/v1',
  })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

