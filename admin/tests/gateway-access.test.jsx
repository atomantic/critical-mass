/** @vitest-environment jsdom */
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import GatewayAccess from '../src/components/GatewayAccess'
import { mockApi } from './fixtures/vitestApi'

vi.mock('../src/lib/router', () => ({ Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a> }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('GatewayAccess', () => {
  it('shows loading and a retry control when the session status cannot be read', async () => {
    let resolveSession
    const fetch = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSession = resolve }))
      .mockResolvedValueOnce(Response.json({ required: true }))
    mockApi(['GET /api/auth/session'], fetch)

    render(<GatewayAccess />)
    expect(screen.queryByRole('link', { name: 'Celestial visualization showcase' })).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Checking…')
    expect(screen.queryByLabelText('Current password')).toBeNull()

    resolveSession(Response.json({}, { status: 500 }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.queryByLabelText('Current password')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByLabelText('Current password')).toBeTruthy()
    expect(screen.getByText('Password set')).toBeTruthy()
    expect(screen.queryByText('open')).toBeNull()
    expect(screen.queryByText('Require sign-in')).toBeNull()
  })

  it('sends the current password for changes and omits the reset control', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ required: true }))
      .mockResolvedValueOnce(Response.json({}))
    mockApi(['GET /api/auth/session', 'PUT /api/auth/password'], fetch)

    render(<GatewayAccess />)
    await screen.findByLabelText('Current password')
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-secret' } })
    fireEvent.change(screen.getByLabelText('New password (min 8 characters)'), { target: { value: 'new-secret' } })
    fireEvent.change(screen.getByLabelText('Confirm'), { target: { value: 'new-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }))

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ password: 'new-secret', currentPassword: 'old-secret' })
    expect(await screen.findByText('Password changed.')).toBeTruthy()

    expect(screen.queryByRole('button', { name: 'Reset password' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
  })
})

describe('gateway restart confirmation', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true }
    HTMLDialogElement.prototype.close = function () {
      this.open = false
      this.dispatchEvent(new Event('close'))
    }
  })

  afterEach(() => {
    delete HTMLDialogElement.prototype.showModal
    delete HTMLDialogElement.prototype.close
  })

  async function openRestartDialog(requestRestart) {
    mockApi([
      'GET /api/auth/session',
      'POST /api/gateway/restart',
    ], async (url, init) => url === '/api/gateway/restart'
      ? requestRestart(init)
      : Response.json({ required: true }))
    render(<GatewayAccess />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restart gateway' }))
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
    const requestRestart = vi.fn(() => new Promise(resolve => { acceptRestart = resolve }))
    const dialog = await openRestartDialog(requestRestart)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect(requestRestart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: 'POST' }))
    const pending = within(dialog).getByRole('button', { name: 'Restarting...' })
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' })
    expect(pending.disabled).toBe(true)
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

    expect((await within(dialog).findByRole('alert')).textContent).toBe('PM2 did not respond')
    expect(within(dialog).getByRole('button', { name: 'Cancel' }).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart gateway' }))

    expect(await screen.findByText('Gateway restart requested — reconnecting shortly.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requestRestart).toHaveBeenCalledTimes(2)
  })
})
