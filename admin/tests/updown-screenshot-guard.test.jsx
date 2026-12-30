import React, { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ContractScreenshot from '../src/components/updown/ContractScreenshot.jsx'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'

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
})
