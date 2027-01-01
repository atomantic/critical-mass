/** @vitest-environment jsdom */
import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import GatewayAccess from '../src/components/GatewayAccess'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))


describe('GatewayAccess', () => {
  it('shows the password form at once without reading the session', async () => {
    const fetch = vi.fn()
    mockApi([], fetch)

    render(<GatewayAccess />)

    expect(screen.getByLabelText('Current password')).toBeTruthy()
    expect(screen.getByText('Password set')).toBeTruthy()
    expect(screen.queryByText('Checking…')).toBeNull()
    expect(screen.queryByText('open')).toBeNull()
    expect(screen.queryByText('Require sign-in')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends the current password for changes and omits the reset control', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({}))
    mockApi(['PUT /api/auth/password'], fetch)

    render(<GatewayAccess />)
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-secret' } })
    fireEvent.change(screen.getByLabelText('New password (min 8 characters)'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('Confirm'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ password: 'new-secret', currentPassword: 'old-secret' })
    expect(await screen.findByText('Password changed.')).toBeTruthy()

    expect(screen.queryByRole('button', { name: 'Reset password' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
  })

  it('disables Sign out with aria-busy while DELETE /api/auth/session is pending and re-enables on failure', async () => {
    const pendingSignOut = Promise.withResolvers()
    const fetch = vi.fn(() => pendingSignOut.promise)
    mockApi(['DELETE /api/auth/session'], fetch)

    render(<GatewayAccess />)
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    fireEvent.click(signOut)

    expect(signOut.getAttribute('aria-disabled')).toBe('true')
    expect(signOut.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(signOut)
    expect(fetch).toHaveBeenCalledTimes(1)

    pendingSignOut.resolve(Response.json({ error: 'Session store unavailable' }, { status: 503 }))
    expect((await screen.findByRole('alert')).textContent).toContain('Session store unavailable')
    await waitFor(() => {
      expect(signOut.getAttribute('aria-disabled')).toBeNull()
      expect(signOut.getAttribute('aria-busy')).toBeNull()
    })
  })
})

describe('gateway restart confirmation', () => {
  async function openRestartDialog(requestRestart) {
    mockApi(['POST /api/gateway/restart'], async (_url, init) => requestRestart(init))
    render(<GatewayAccess />)
    fireEvent.click(screen.getByRole('button', { name: 'Restart gateway' }))
    return screen.getByRole('dialog', { name: 'Restart the gateway?' })
  }

  it.each(['Cancel', 'backdrop'])('dismisses via %s without requesting a restart', async (dismissal) => {
    const requestRestart = vi.fn()
    const dialog = await openRestartDialog(requestRestart)
    expect(requestRestart).not.toHaveBeenCalled()

    fireEvent.click(dismissal === 'Cancel' ? within(dialog).getByRole('button', { name: 'Cancel' }) : dialog)

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requestRestart).not.toHaveBeenCalled()
  })

  it('sends one POST on confirmation and reports acceptance after the pending state', async () => {
    let acceptRestart
    const requestRestart = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers()
      acceptRestart = resolve
      return promise
    })
    const dialog = await openRestartDialog(requestRestart)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect(requestRestart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: 'POST' }))
    const pending = within(dialog).getByRole('button', { name: 'Restarting...' })
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' })
    expect(pending.getAttribute('aria-disabled')).toBe('true')
    expect(cancel.disabled).toBe(true)
    fireEvent.click(pending)
    fireEvent.click(dialog)
    expect(requestRestart).toHaveBeenCalledTimes(1)
    expect(dialog.open).toBe(true)

    acceptRestart(Response.json({ success: true }, { status: 202 }))

    expect(await screen.findByText('Gateway restart requested — reconnecting shortly.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the failure in the dialog and allows a retry', async () => {
    const requestRestart = vi.fn()
      .mockResolvedValueOnce(Response.json({ success: false, error: 'PM2 did not respond' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ success: true }, { status: 202 }))
    const dialog = await openRestartDialog(requestRestart)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect((await within(dialog).findByRole('alert')).textContent).toBe('PM2 did not respond. The request may have been applied; refresh status before retrying.')
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect(await screen.findByText('Gateway restart requested — reconnecting shortly.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requestRestart).toHaveBeenCalledTimes(2)
  })
})
