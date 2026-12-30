import React, { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ContractScreenshot from '../src/components/updown/ContractScreenshot.jsx'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { deferred } from './fixtures/deferred'

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('ContractScreenshot readiness guards', () => {
  it('disables upload trigger and ignores click, drop, and paste when zero enabled providers exist', async () => {
    const api = mockApi({
      'GET /api/updown/providers': { providers: [] },
      'POST /api/updown/screenshot': { extracted: {} },
    })
    const rootRef = createRef()
    render(
      <BrowserRouter>
        <div ref={rootRef}>
          <ContractScreenshot rootRef={rootRef} saving={false} onApply={vi.fn()} />
        </div>
      </BrowserRouter>,
    )

    expect(await screen.findByText(/No enabled API providers/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'AI Providers' }).getAttribute('href')).toBe('/ai')

    const uploadButton = screen.getByRole('button', { name: /Add an AI provider to upload screenshots/ })
    expect(uploadButton.disabled).toBe(true)

    // Clicking the disabled button must not open the file picker or trigger an error.
    const fileInput = rootRef.current.querySelector('input[type="file"]')
    const inputClick = vi.spyOn(fileInput, 'click')
    fireEvent.click(uploadButton)
    expect(inputClick).not.toHaveBeenCalled()

    // Dropping a file on the wrapper must be ignored without showing "Select an AI provider first".
    const file = new File(['png'], 'shot.png', { type: 'image/png' })
    fireEvent.drop(uploadButton.parentElement, { dataTransfer: { files: [file] } })

    // Pasting an image must also be ignored.
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: { items: [{ type: 'image/png', getAsFile: () => file }] },
    })
    rootRef.current.dispatchEvent(pasteEvent)

    expect(screen.queryByText('Select an AI provider first')).toBeNull()
    expect(api.calls.filter(call => call.method === 'POST')).toHaveLength(0)
  })

  it('enables the dropzone once a provider is selected', async () => {
    mockApi({
      'GET /api/updown/providers': {
        providers: [
          { id: 'openai', name: 'OpenAI', defaultModel: 'gpt-4o', models: ['gpt-4o'] },
        ],
      },
    })
    const rootRef = createRef()
    render(
      <BrowserRouter>
        <div ref={rootRef}>
          <ContractScreenshot rootRef={rootRef} saving={false} onApply={vi.fn()} />
        </div>
      </BrowserRouter>,
    )

    await waitFor(() => expect(screen.getByRole('option', { name: 'OpenAI' })).toBeTruthy())
    expect(screen.getByRole('button', { name: /Add an AI provider to upload screenshots/ }).disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('AI Provider'), { target: { value: 'openai' } })
    const uploadButton = screen.getByRole('button', { name: /Drop, paste, or click to upload screenshot/ })
    expect(uploadButton.disabled).toBe(false)
  })

  it('blocks stored selection while providers are loading and invalidates stale selection once loaded', async () => {
    localStorage.setItem('updown-screenshot-provider', 'stale-provider')
    localStorage.setItem('updown-screenshot-model', 'stale-model')
    const providersPending = deferred()
    const postCalls = []
    mockApi(['GET /api/updown/providers', 'POST /api/updown/screenshot?providerId=stale-provider&model=stale-model'], (url, options) => {
      if (url === '/api/updown/providers') return providersPending.promise
      postCalls.push({ url, options })
      return Promise.resolve(Response.json({ success: true, extracted: { target: 999 } }))
    })

    const rootRef = createRef()
    render(
      <BrowserRouter>
        <div ref={rootRef}>
          <ContractScreenshot rootRef={rootRef} saving={false} onApply={vi.fn()} />
        </div>
      </BrowserRouter>,
    )

    // While providers are still loading (null), the stored selection must not enable uploads or invoke the gateway.
    const uploadButton = screen.getByRole('button', { name: /Add an AI provider to upload screenshots/ })
    expect(uploadButton.disabled).toBe(true)

    const file = new File(['png'], 'shot.png', { type: 'image/png' })
    const fileInput = rootRef.current.querySelector('input[type="file"]')
    fireEvent.change(fileInput, { target: { files: [file] } })
    fireEvent.drop(uploadButton.parentElement, { dataTransfer: { files: [file] } })
    expect(postCalls).toHaveLength(0)

    // Resolve providers without the stored provider: stale selection is invalidated and stays blocked.
    await act(async () => {
      providersPending.resolve(Response.json({
        success: true,
        providers: [{ id: 'openai', name: 'OpenAI', defaultModel: 'gpt-4o', models: ['gpt-4o'] }],
      }))
      await providersPending.promise
    })

    await waitFor(() => expect(screen.getByRole('option', { name: 'OpenAI' })).toBeTruthy())
    expect(screen.getByLabelText('AI Provider').value).toBe('')
    expect(screen.getByRole('button', { name: /Add an AI provider to upload screenshots/ }).disabled).toBe(true)

    // Hidden file input change still does not call the gateway.
    fireEvent.change(fileInput, { target: { files: [file] } })
    expect(postCalls).toHaveLength(0)
  })

  it('blocks stored selection when provider load fails and prevents hidden file input from calling gateway', async () => {
    localStorage.setItem('updown-screenshot-provider', 'openai')
    localStorage.setItem('updown-screenshot-model', 'gpt-4o')
    const postCalls = []
    let providerAttempt = 0
    mockApi(['GET /api/updown/providers', 'POST /api/updown/screenshot?providerId=openai&model=gpt-4o'], (url) => {
      if (url === '/api/updown/providers') {
        providerAttempt += 1
        if (providerAttempt === 1) {
          return Promise.resolve(Response.json({ success: false, error: 'Providers unavailable' }, { status: 503 }))
        }
        return Promise.resolve(Response.json({ success: true, providers: [] }))
      }
      postCalls.push(url)
      return Promise.resolve(Response.json({ success: true, extracted: { target: 500 } }))
    })

    const rootRef = createRef()
    render(
      <BrowserRouter>
        <div ref={rootRef}>
          <ContractScreenshot rootRef={rootRef} saving={false} onApply={vi.fn()} />
        </div>
      </BrowserRouter>,
    )

    expect(await screen.findByText(/Could not load AI providers/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Add an AI provider to upload screenshots/ }).disabled).toBe(true)

    // Even if the hidden file input fires after an error or after a retry where the provider disappeared, no gateway POST is sent.
    const file = new File(['png'], 'shot.png', { type: 'image/png' })
    const fileInput = rootRef.current.querySelector('input[type="file"]')
    fireEvent.change(fileInput, { target: { files: [file] } })
    expect(postCalls).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/No enabled API providers/)).toBeTruthy()
    fireEvent.change(fileInput, { target: { files: [file] } })
    expect(postCalls).toHaveLength(0)
    expect(screen.getByLabelText('AI Provider').value).toBe('')
  })
})
