import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import Providers from '../src/components/ai/Providers'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

const api = (id, name) => ({ id, name, type: 'api', enabled: true, endpoint: `https://${id}.example.test/v1` })
const one = api('one', 'First')
const two = api('two', 'Second')
const three = api('three', 'Third')
const sampleOne = api('sample-one', 'Sample One')
const sampleTwo = api('sample-two', 'Sample Two')

// A provider list the writes change, so each reload renders the result.
function stubProviders({ providers = [], samples = [], routes = {} } = {}) {
  let list = [...providers]
  const remove = id => () => {
    list = list.filter(provider => provider.id !== id)
    return jsonReply({})
  }
  return mockApi({
    'GET /api/providers': () => jsonReply({ providers: list, activeProvider: 'one' }),
    'GET /api/providers/samples': { providers: samples },
    'POST /api/providers': {},
    'PUT /api/providers/active': {},
    'DELETE /api/providers/one': remove('one'),
    'DELETE /api/providers/two': remove('two'),
    'DELETE /api/providers/three': remove('three'),
    ...routes,
  })
}

const button = name => screen.getByRole('button', { name })
const focused = () => document.activeElement

// A real click focuses the button first; fireEvent.click alone does not.
async function activate(name) {
  const target = button(name)
  target.focus()
  await act(async () => { fireEvent.click(target) })
  return target
}

async function renderProviders(options) {
  stubProviders(options)
  render(<Providers />)
  await screen.findByRole('button', { name: 'Load Samples' })
}

async function confirmDelete(name) {
  await activate(`Delete ${name}`)
  const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete provider' })
  confirm.focus()
  await act(async () => { fireEvent.click(confirm) })
}

describe('AI Providers button names', () => {
  it('names every per-provider and sample action after its provider', async () => {
    await renderProviders({ providers: [one, { ...two, enabled: false }, three], samples: [sampleOne, sampleTwo] })
    await activate('Load Samples')
    await screen.findByText('Sample One')
    for (const name of [
      'Add Sample One', 'Add Sample Two',
      'Test First', 'Refresh models for First', 'Disable First', 'Edit First', 'Delete First',
      'Test Second', 'Refresh models for Second', 'Enable Second', 'Edit Second', 'Delete Second',
      'Set Default for Third',
    ]) expect(button(name)).toBeTruthy()
  })
})

describe('AI Providers focus', () => {
  it.each([
    ['loaded', { samples: [sampleOne] }, 'Sample One'],
    ['empty', { samples: [] }, 'No supported API sample providers are available.'],
    ['failed', { routes: { 'GET /api/providers/samples': () => jsonReply({ error: 'offline' }, 500) } }, /Could not load sample providers/],
  ])('returns to Load Samples when the %s sample panel is closed', async (_state, options, text) => {
    await renderProviders(options)
    await activate('Load Samples')
    await screen.findByText(text)
    await activate('Close')
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    expect(focused()).toBe(button('Load Samples'))
  })

  it('moves to the next sample, then the previous one, then Load Samples as samples are added', async () => {
    const sampleThree = api('sample-three', 'Sample Three')
    await renderProviders({ samples: [sampleOne, sampleTwo, sampleThree] })
    await activate('Load Samples')
    await screen.findByText('Sample One')

    await activate('Add Sample Two')
    await waitFor(() => expect(focused()).toBe(button('Add Sample Three')))
    await activate('Add Sample Three')
    await waitFor(() => expect(focused()).toBe(button('Add Sample One')))
    await activate('Add Sample One')
    await waitFor(() => expect(focused()).toBe(button('Load Samples')))
  })

  it('follows the focused sample when two additions finish together in reverse order', async () => {
    const samples = ['a', 'b', 'c', 'd'].map(id => api(id, `Sample ${id}`))
    const writes = new Map()
    await renderProviders({ samples, routes: { 'POST /api/providers': async request => {
      const write = Promise.withResolvers()
      writes.set((await request.json()).id, write)
      return write.promise
    } } })
    await activate('Load Samples')
    await screen.findByText('Sample a')
    await activate('Add Sample a')
    await activate('Add Sample c')
    await waitFor(() => expect(writes.size).toBe(2))

    await act(async () => {
      writes.get('c').resolve(jsonReply({}))
      writes.get('a').resolve(jsonReply({}))
    })
    await waitFor(() => expect(focused()).toBe(button('Add Sample d')))
  })

  it('returns to Load Samples after Add All removes the panel', async () => {
    await renderProviders({ samples: [sampleOne, sampleTwo] })
    await activate('Load Samples')
    await screen.findByText('Sample One')
    await activate('Add All (2)')
    await waitFor(() => expect(focused()).toBe(button('Load Samples')))
  })

  it('moves to the card Edit button once Set Default succeeds', async () => {
    const write = Promise.withResolvers()
    await renderProviders({ providers: [one, two], routes: { 'PUT /api/providers/active': () => write.promise } })
    const trigger = await activate('Set Default for Second')
    expect(focused()).toBe(trigger)
    await act(async () => { write.resolve(jsonReply({})) })
    await waitFor(() => expect(focused()).toBe(button('Edit Second')))
  })

  it('leaves focus where the operator moved it while Set Default was in flight', async () => {
    const write = Promise.withResolvers()
    await renderProviders({ providers: [one, two], routes: { 'PUT /api/providers/active': () => write.promise } })
    await activate('Set Default for Second')
    button('Add Provider').focus()
    await act(async () => { write.resolve(jsonReply({})) })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Set Default for Second' })).toBeNull())
    expect(focused()).toBe(button('Add Provider'))
  })

  it('stays on Set Default when the write is rejected', async () => {
    await renderProviders({ providers: [one, two], routes: { 'PUT /api/providers/active': () => jsonReply({ error: 'No' }, 500) } })
    const trigger = await activate('Set Default for Second')
    await screen.findByRole('alert')
    expect(focused()).toBe(trigger)
  })

  it('moves to the next card, then the previous one, then Add Provider as providers are deleted', async () => {
    await renderProviders({ providers: [one, two, three] })
    await confirmDelete('Second')
    await waitFor(() => expect(focused()).toBe(button('Edit Third')))
    await confirmDelete('Third')
    await waitFor(() => expect(focused()).toBe(button('Edit First')))
    await confirmDelete('First')
    await waitFor(() => expect(focused()).toBe(button('Add Provider')))
  })

  it('keeps the deletion target when a sample addition finishes during the reload', async () => {
    let list = [one, two, three]
    let reloads = null
    const write = Promise.withResolvers()
    const reply = () => jsonReply({ providers: list, activeProvider: 'one' })
    await renderProviders({ samples: [sampleOne], routes: {
      'GET /api/providers': () => {
        if (!reloads) return reply()
        const reload = Promise.withResolvers()
        reloads.push(reload)
        return reload.promise
      },
      'POST /api/providers': () => write.promise,
      'DELETE /api/providers/two': () => { list = [one, three]; return jsonReply({}) },
    } })
    await activate('Load Samples')
    await screen.findByText('Sample One')
    await activate('Add Sample One')

    reloads = []
    await confirmDelete('Second')
    await waitFor(() => expect(reloads).toHaveLength(1))
    await act(async () => { write.resolve(jsonReply({})) })
    await waitFor(() => expect(reloads).toHaveLength(2))
    await act(async () => { reloads[0].resolve(reply()) })
    await act(async () => { reloads[1].resolve(reply()) })
    await waitFor(() => expect(focused()).toBe(button('Edit Third')))
  })

  it('keeps focus in the dialog when deletion fails, and returns it to Delete on cancel', async () => {
    await renderProviders({ providers: [one], routes: { 'DELETE /api/providers/one': () => jsonReply({ error: 'No' }, 500) } })
    await confirmDelete('First')
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('alert')).toBeTruthy()
    expect(dialog.contains(focused())).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(focused()).toBe(button('Delete First'))
  })

  it('focuses the Name input even when native showModal focuses the slotted scroll container', async () => {
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function () {
      this.open = true
      const scrollBody = this.querySelector('.overflow-y-auto')
      if (scrollBody) {
        scrollBody.tabIndex = -1
        scrollBody.focus()
      }
    })
    try {
      await renderProviders({ providers: [one] })

      await activate('Add Provider')
      let dialog = screen.getByRole('dialog', { name: 'Add Provider' })
      let nameInput = within(dialog).getByLabelText('Name *')
      expect(nameInput.hasAttribute('data-dialog-initial-focus')).toBe(true)
      expect(focused()).toBe(nameInput)
      await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' })) })

      await activate('Edit First')
      dialog = screen.getByRole('dialog', { name: 'Edit Provider' })
      nameInput = within(dialog).getByLabelText('Name *')
      expect(nameInput.hasAttribute('data-dialog-initial-focus')).toBe(true)
      expect(focused()).toBe(nameInput)
    } finally {
      showModalSpy.mockRestore()
    }
  })
})
