import React, { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readStorageItem, writeStorageItem } from '../src/utils/safeStorage.mjs'
import ContractScreenshot from '../src/components/updown/ContractScreenshot.jsx'
import { mockApi } from './fixtures/vitestApi'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('safeStorage helpers', () => {
  it('reads and writes values normally when localStorage works', () => {
    expect(writeStorageItem('cm-test-key', 'hello')).toBe(true)
    expect(readStorageItem('cm-test-key', 'fallback')).toBe('hello')
    expect(readStorageItem('cm-missing-key', 'fallback')).toBe('fallback')
    localStorage.removeItem('cm-test-key')
  })

  it('returns fallback and false when getItem/setItem throw', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })

    expect(readStorageItem('cm-blocked', 'default-val')).toBe('default-val')
    expect(writeStorageItem('cm-blocked', 'value')).toBe(false)
  })

  it('returns fallback and false when accessing localStorage itself throws', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Access denied', 'SecurityError')
      },
    })
    try {
      expect(readStorageItem('cm-denied', 'safe')).toBe('safe')
      expect(writeStorageItem('cm-denied', 'value')).toBe(false)
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    }
  })
})

describe('ContractScreenshot with restricted localStorage', () => {
  it('mounts and updates provider and model in memory when localStorage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError')
    })
    mockApi(['GET /api/updown/providers'], async () => Response.json({
      providers: [
        { id: 'openai', name: 'OpenAI', defaultModel: 'gpt-4o', models: ['gpt-4o', 'gpt-4.1'] },
      ],
    }))

    const rootRef = createRef()
    render(<div ref={rootRef}><ContractScreenshot rootRef={rootRef} saving={false} onApply={vi.fn()} /></div>)

    const providerSelect = await screen.findByLabelText('AI Provider')
    await waitFor(() => expect(screen.getByRole('option', { name: 'OpenAI' })).toBeTruthy())

    fireEvent.change(providerSelect, { target: { value: 'openai' } })
    expect(providerSelect.value).toBe('openai')

    const modelSelect = screen.getByLabelText('AI Model')
    await waitFor(() => expect(modelSelect.value).toBe('gpt-4o'))

    fireEvent.change(modelSelect, { target: { value: 'gpt-4.1' } })
    expect(modelSelect.value).toBe('gpt-4.1')
  })
})
