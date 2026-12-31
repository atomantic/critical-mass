import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import OperatorLogin from '../src/components/OperatorLogin'
import { getRealtimeClient } from '../src/lib/realtime'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
afterEach(() => { vi.clearAllMocks() })

function sessionResponse(session = { required: true, authenticated: false }) {
  return Response.json(session)
}

describe('OperatorLogin recovery', () => {
  it('points the operator at the Gateway page for the password', async () => {
    mockApi(['GET /api/auth/session'], async () => sessionResponse())
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    expect(await screen.findByText('Enter the operator password managed on the Gateway page.')).toBeTruthy()
  })

  it('treats a non-OK JSON session response as unreachable', async () => {
    mockApi(['GET /api/auth/session'], async () => Response.json({ error: 'proxy error' }, { status: 502 }))
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.queryByText('Private controls')).toBeNull()
    expect(screen.queryByLabelText('Password')).toBeNull()
  })

  it('offers a session retry without exposing the password form when the gateway is unreachable', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce(sessionResponse())
    mockApi(['GET /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByRole('heading', { name: "Can't reach the gateway" })).toBeTruthy()
    expect(screen.queryByLabelText('Password')).toBeNull()
    fireEvent.click(retry)

    await screen.findByLabelText('Password')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shows a clear error and keeps the form available when sign-in fetch rejects', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockRejectedValueOnce(new Error('connection reset'))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    const password = await screen.findByLabelText('Password')
    fireEvent.change(password, { target: { value: 'correct horse battery staple' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Your password was not checked')
    expect(screen.getByRole('button', { name: 'Sign in' }).disabled).toBe(false)
  })

  it.each([
    [429, 'Sign-in failed: too many requests were sent. Wait a moment and try again.'],
    [502, 'Sign-in failed: the server is temporarily unavailable. Wait a moment and try again.'],
  ])('does not call HTTP %s a bad password when the response has no error body', async (status, expected) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce(new Response('Invalid JSON', { status: status }))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toBe(expected)
  })

  it('identifies an empty 401 response as a rejected password', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce(new Response('Invalid JSON', { status: 401 }))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    expect((await screen.findByRole('alert')).textContent).toBe('That password was not accepted.')
  })

  it('preserves the first-password bootstrap screen after a successful retry', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('gateway restarting'))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: true, bootstrapSecretRequired: true }))
    mockApi(['GET /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('heading', { name: 'Set up operator access' })).toBeTruthy()
    expect(screen.getByLabelText('Bootstrap secret')).toBeTruthy()
    expect(screen.getByLabelText('New password (min 8 characters)')).toBeTruthy()
  })

  it.each([
    [502, { error: 'proxy error' }, 'Session check failed: the server is temporarily unavailable. Wait a moment and try again.', 'HTTP 502 — Bad Gateway', 'proxy error'],
    [403, { error: 'Origin rejected' }, 'Session check failed: this action is not permitted. Check your access settings and try again.', 'HTTP 403 — Forbidden', 'Origin rejected'],
  ])('displays the formatted HTTP %s reason in RecoveryCard with allowlisted Technical details', async (status, body, expectedMessage, expectedDetail, rawBody) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(body, { status }))
      .mockResolvedValueOnce(sessionResponse())
    mockApi(['GET /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain(expectedMessage)
    expect(screen.queryByText(expectedDetail)).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(expectedDetail)).toBeTruthy()
    expect(document.body.textContent).not.toContain(rawBody)

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByLabelText('Password')
  })

  it('never exposes arbitrary reverse-proxy 502 bodies or fabricated secrets in pre-auth Technical details', async () => {
    const fabricatedBearer = 'fab-bearer-token-998877'
    const fabricatedSecret = 'fab-proxy-secret-445566'
    const fabricatedPassword = 'fab-upstream-pass-112233'
    mockApi(['GET /api/auth/session'], async () => Response.json({
      error: `Upstream proxy 502: Authorization: Bearer ${fabricatedBearer}; api_secret=${fabricatedSecret}; password="${fabricatedPassword}"`,
    }, { status: 502 }))
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy()
    const toggle = screen.getByRole('button', { name: 'Technical details' })
    fireEvent.click(toggle)

    expect(screen.getByText('HTTP 502 — Bad Gateway')).toBeTruthy()
    expect(document.body.textContent).not.toContain(fabricatedBearer)
    expect(document.body.textContent).not.toContain(fabricatedSecret)
    expect(document.body.textContent).not.toContain(fabricatedPassword)
    expect(document.body.textContent).not.toContain('Upstream proxy 502')
  })

  it('distinguishes malformed session responses from network unreachability with Technical details', async () => {
    mockApi(['GET /api/auth/session'], async () => Response.json({ unexpected: true }))
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('heading', { name: 'Session check failed' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('Session probe returned an invalid response')
    expect(screen.queryByText(/unexpected session payload/)).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.getByText(/unexpected session payload/)).toBeTruthy()
  })

  it('tucks allowlisted network rejection detail behind collapsed Technical details without leaking raw error text', async () => {
    const fabricatedToken = 'fab-net-token-776655'
    mockApi(['GET /api/auth/session'], async () => {
      throw new Error(`connection refused to https://ops:fab-pass-123@proxy.internal/api?token=${fabricatedToken}`)
    })
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('heading', { name: "Can't reach the gateway" })).toBeTruthy()
    expect(screen.queryByText('Connection refused')).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Technical details' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(screen.getByText('Connection refused')).toBeTruthy()
    expect(document.body.textContent).not.toContain(fabricatedToken)
    expect(document.body.textContent).not.toContain('fab-pass-123')
    expect(document.body.textContent).not.toContain('proxy.internal')
  })

  it('does not reflect raw 502 proxy error bodies with fabricated tokens during pre-auth sign-in', async () => {
    const fabricatedBearer = 'fab-signin-bearer-123456'
    const fabricatedSecret = 'fab-signin-secret-654321'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce(Response.json({
        error: `Proxy error: Authorization: Bearer ${fabricatedBearer} secret=${fabricatedSecret}`,
      }, { status: 502 }))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'test-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Sign-in failed: the server is temporarily unavailable. Wait a moment and try again.')
    expect(document.body.textContent).not.toContain(fabricatedBearer)
    expect(document.body.textContent).not.toContain(fabricatedSecret)
  })

  it('uses fixed pre-auth status copy on fabricated 403 sign-in responses without exposing Cookie headers or EC PRIVATE KEY PEM blocks', async () => {
    const firstCookie = 'fab-cookie-one-111'
    const secondCookie = 'fab-cookie-two-222'
    const setCookieVal = 'fab-set-cookie-333'
    const pemLine1 = 'MHcCAQEEIFabricatedEcPrivateKeyPayloadLine1'
    const pemLine2 = 'FabricatedEcPrivateKeyPayloadLine2=='
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockResolvedValueOnce(Response.json({
        error: [
          `Upstream 403 Forbidden`,
          `Cookie: cm_session=${firstCookie}; cm_csrf=${secondCookie}`,
          `Set-Cookie: cm_session=${setCookieVal}; Path=/; HttpOnly; SameSite=Strict`,
          '-----BEGIN EC PRIVATE KEY-----',
          pemLine1,
          pemLine2,
          '-----END EC PRIVATE KEY-----',
        ].join('\n'),
      }, { status: 403 }))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'test-pass' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Sign-in failed: this action is not permitted. Check your access settings and try again.')
    for (const leaked of [firstCookie, secondCookie, setCookieVal, pemLine1, pemLine2, 'BEGIN EC PRIVATE KEY', 'END EC PRIVATE KEY', 'Upstream 403']) {
      expect(document.body.textContent).not.toContain(leaked)
    }
  })
})

describe('OperatorLogin unreadable auth file', () => {
  const unreadable = { required: true, authenticated: false, bootstrapRequired: false, bootstrapSecretRequired: false, authFileUnreadable: true }

  it('shows the recovery card instead of a password form and keeps realtime paused', async () => {
    mockApi(['GET /api/auth/session'], async () => sessionResponse(unreadable))
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)

    expect(await screen.findByRole('heading', { name: 'Operator auth file is unreadable' })).toBeTruthy()
    expect(screen.getByText(/data\/operator-auth\.json/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    expect(screen.queryByLabelText('Password')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(screen.queryByText('Private controls')).toBeNull()
    expect(getRealtimeClient().connected).toBe(false)
    expect(socket.latest().readyState).toBe(3)
  })

  it('moves to the setup form after Try again once the gateway recovers with bootstrap required', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse(unreadable))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: true, bootstrapSecretRequired: false }))
    mockApi(['GET /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('heading', { name: 'Set up operator access' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Operator auth file is unreadable' })).toBeNull()
    expect(screen.getByLabelText('New password (min 8 characters)')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('moves to the sign-in form after Try again once the gateway recovers with a saved password', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse(unreadable))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false }))
    mockApi(['GET /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))

    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Operator sign-in' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Operator auth file is unreadable' })).toBeNull()
  })

  it('shows the unreachable card when Try again gets no response', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse(unreadable))
      .mockRejectedValueOnce(new Error('connection refused'))
    mockApi(['GET /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))

    expect(await screen.findByRole('heading', { name: "Can't reach the gateway" })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Operator auth file is unreadable' })).toBeNull()
  })
})

describe('OperatorLogin session expiry', () => {
  it('pauses realtime on an API 401 and reconnects as soon as sign-in succeeds', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce(Response.json({ error: 'Sign in required' }, { status: 401 }))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false }))
      .mockResolvedValueOnce(Response.json({ authenticated: true }))
    mockApi([
      'GET /api/anything',
      'GET /api/auth/session',
      'POST /api/auth/session',
    ], fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    await apiGet('/api/anything')
    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.queryByText('Private controls')).toBeNull()
    expect(getRealtimeClient().connected).toBe(false)
    expect(socket.latest().readyState).toBe(3)
    expect(socket.connections).toHaveLength(1)

    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await screen.findByText('Private controls')
    expect(socket.connections).toHaveLength(2)
  })

  it('resumes realtime when the post-401 session probe finds the session still valid', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce(Response.json({ error: 'Sign in required' }, { status: 401 }))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
    mockApi(['GET /api/anything', 'GET /api/auth/session'], fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    expect(socket.connections).toHaveLength(1)
    await apiGet('/api/anything')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await screen.findByText('Private controls')
    expect(socket.connections[0].readyState).toBe(3)
    await waitFor(() => expect(socket.connections).toHaveLength(2))
  })

  it('re-probes session after unauthorized and displays the current bootstrap requirements', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce(Response.json({ error: 'Sign in required' }, { status: 401 }))
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: true, bootstrapSecretRequired: true }))
    mockApi(['GET /api/anything', 'GET /api/auth/session'], fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    await apiGet('/api/anything')
    expect(await screen.findByRole('heading', { name: 'Set up operator access' })).toBeTruthy()
    expect(screen.getByLabelText('Bootstrap secret')).toBeTruthy()
    expect(screen.getByLabelText('Confirm password')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('coalesces overlapping unauthorized responses into one session probe', async () => {
    let resolveProbe
    const probe = new Promise((resolve) => { resolveProbe = resolve })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: true }))
      .mockResolvedValueOnce(Response.json({ error: 'Unauthorized' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: 'Unauthorized' }, { status: 401 }))
      .mockReturnValueOnce(probe)
    mockApi([
      'GET /api/auth/session',
      'GET /api/one',
      'GET /api/two',
    ], fetchMock)
    const { apiGet } = await import('../src/utils/apiClient')
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    await Promise.all([apiGet('/api/one'), apiGet('/api/two')])
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    resolveProbe(sessionResponse({ required: true, authenticated: false }))
    await screen.findByLabelText('Password')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each(['sign-in', 'bootstrap'])('ignores repeated %s submits while credentials are in flight', async (mode) => {
    let resolveSubmit
    const pending = new Promise((resolve) => { resolveSubmit = resolve })
    const bootstrap = mode === 'bootstrap'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: bootstrap, bootstrapSecretRequired: bootstrap }))
      .mockReturnValueOnce(pending)
    mockApi([
      'GET /api/auth/session',
      'POST /api/auth/session',
      'PUT /api/auth/password',
    ], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    const password = await screen.findByLabelText(bootstrap ? 'New password (min 8 characters)' : 'Password')
    if (bootstrap) {
      fireEvent.change(screen.getByLabelText('Bootstrap secret'), { target: { value: 'one-time' } })
      fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'longpassword' } })
    }
    fireEvent.change(password, { target: { value: bootstrap ? 'longpassword' : 'secret' } })
    const button = screen.getByRole('button', { name: bootstrap ? 'Create operator password' : 'Sign in' })
    // fireEvent.click does not move focus the way a pointer press does.
    button.focus()
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'))
    expect(document.activeElement).toBe(button)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(password.readOnly).toBe(true)
    expect(password.disabled).toBe(false)
    // The form's own guard drops a submit that bypasses the busy button.
    // (jsdom has no implicit submission; ui-button.test.jsx covers the button.)
    fireEvent.submit(password.closest('form'))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => {
      resolveSubmit(Response.json({}, { status: 401 }))
    })
    await screen.findByRole('alert')
    expect(screen.getByRole('button', { name: bootstrap ? 'Create operator password' : 'Sign in' }).getAttribute('aria-disabled')).toBeNull()
    expect(password.readOnly).toBe(false)
    // A rejected password leaves focus in the password field, even after a click.
    if (!bootstrap) expect(document.activeElement).toBe(password)
  })

  it('focuses a rejected bootstrap secret after a submit from the password field', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse({ required: true, authenticated: false, bootstrapRequired: true, bootstrapSecretRequired: true }))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }))
    mockApi(['GET /api/auth/session', 'PUT /api/auth/password'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    const password = await screen.findByLabelText('New password (min 8 characters)')
    const secret = screen.getByLabelText('Bootstrap secret')
    fireEvent.change(secret, { target: { value: 'wrong' } })
    fireEvent.change(password, { target: { value: 'longpassword' } })
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: 'longpassword' } })
    password.focus()
    fireEvent.submit(password.closest('form'))
    await waitFor(() => expect(document.activeElement).toBe(secret))
  })

  it('leaves focus on a button the operator moved to while sign-in was pending', async () => {
    let resolveSubmit
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sessionResponse())
      .mockReturnValueOnce(new Promise(resolve => { resolveSubmit = resolve }))
    mockApi(['GET /api/auth/session', 'POST /api/auth/session'], fetchMock)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    const password = await screen.findByLabelText('Password')
    fireEvent.change(password, { target: { value: 'secret' } })
    password.focus()
    fireEvent.submit(password.closest('form'))
    const button = screen.getByRole('button', { name: /sign/i })
    button.focus()
    await act(async () => {
      resolveSubmit(Response.json({}, { status: 401 }))
    })
    await screen.findByRole('alert')
    expect(document.activeElement).toBe(button)
  })

  it('does not patch window.fetch', async () => {
    const stub = vi.fn().mockResolvedValue(sessionResponse({ required: false, authenticated: false }))
    const api = mockApi(['GET /api/auth/session'], stub)
    render(<OperatorLogin><p>Private controls</p></OperatorLogin>)
    await screen.findByText('Private controls')
    expect(window.fetch).toBe(api.fetch)
  })
})
