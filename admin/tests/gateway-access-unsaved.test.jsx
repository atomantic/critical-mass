/** @vitest-environment jsdom */
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import GatewayAccess from '../src/components/GatewayAccess'
import { BrowserRouter, Route, Routes } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'

afterEach(() => {
  window.history.replaceState({}, '', '/')
})

describe('GatewayAccess unsaved password guard', () => {
  it('blocks navigation and page unload while password inputs are non-empty, and unblocks after save', async () => {
    window.history.replaceState({}, '', '/gateway')
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({}))
    mockApi(['PUT /api/auth/password'], fetch)

    render(
      <BrowserRouter>
        <Routes>
          <Route path="/gateway" element={<GatewayAccess />} />
          <Route path="/gateway/logs" element={<div>Gateway logs page</div>} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-secret' } })

    const unload = new Event('beforeunload', { cancelable: true })
    expect(window.dispatchEvent(unload)).toBe(false)

    // Clicking the inline Gateway logs link prompts before discarding typed password fields
    fireEvent.click(screen.getByRole('link', { name: /Gateway logs/i }))
    expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
    expect(screen.queryByText('Gateway logs page')).toBeNull()
    expect(screen.getByLabelText('Current password').value).toBe('old-secret')

    // Completing a successful password save clears the form and unblocks navigation
    fireEvent.change(screen.getByLabelText('New password (min 8 characters)'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('Confirm'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Password changed.')).toBeTruthy()

    fireEvent.click(screen.getByRole('link', { name: /Gateway logs/i }))
    expect(await screen.findByText('Gateway logs page')).toBeTruthy()
  })
})
