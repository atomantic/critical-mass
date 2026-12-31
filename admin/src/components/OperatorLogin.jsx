import RetryBanner from './ui/RetryBanner'
import PageHeader from './ui/PageHeader'
import BrandMark from './ui/BrandMark'
import Button from './ui/Button'
import StatusAlert from './ui/StatusAlert'
import { FormInput } from './ui/FormControls'
import { useEffect, useRef, useState } from 'react'
import { apiGet, apiPost, apiPut, onUnauthorized } from '../utils/apiClient'
import { formatHttpStatusError } from '../utils/formatOperatorError.mjs'
import { pauseRealtimeClient, reconnectRealtimeClient } from '../lib/realtime'

function RecoveryCard({ title, message, onRetry }) {
  return (
    <main className="min-h-dvh bg-gray-950 text-gray-100 flex items-center justify-center px-4">
      <section className="w-full max-w-sm rounded-xl border border-gray-700 bg-gray-900 p-8 text-center shadow-2xl">
        <BrandMark className="justify-center mb-3 text-lg font-bold text-white" iconClassName="w-7 h-7 shrink-0" />
        <PageHeader title={title} className="justify-center" />
        <RetryBanner
          variant="page"
          className="mt-2 items-stretch!"
          message={message}
          retryLabel="Try again"
          onRetry={onRetry}
          buttonVariant="primary"
          size="md"
        />
      </section>
    </main>
  )
}

export default function OperatorLogin({ children }) {
  const [status, setStatus] = useState('loading')
  const [required, setRequired] = useState(false)
  const [bootstrapRequired, setBootstrapRequired] = useState(false)
  const [bootstrapSecretRequired, setBootstrapSecretRequired] = useState(false)
  const [bootstrapSecret, setBootstrapSecret] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const rejectedFieldRef = useRef(null)
  const submitFocusRef = useRef(null)
  const sessionProbeRef = useRef(null)
  // True while this component holds realtime paused. A probe that finds the
  // session still valid must resume it, or live updates stop until a reload.
  const realtimePausedRef = useRef(false)

  // Keep authentication as an application boundary after the initial session
  // check. If a session expires or a password change revokes it, the mounted
  // SPA must return to sign-in instead of merely showing API errors while
  // continuing to render privileged controls.
  useEffect(() => onUnauthorized(() => {
    realtimePausedRef.current = true
    pauseRealtimeClient()
    setError('')
    setFieldErrors({})
    checkSession()
  }), [])

  const checkSession = async () => {
    if (sessionProbeRef.current) return sessionProbeRef.current
    setStatus('loading')
    setError('')
    setFieldErrors({})
    const probeRequest = (async () => { try {
      const probe = await apiGet('/api/auth/session')
      if (!probe.ok) throw new Error(formatHttpStatusError(probe.status, { prefix: 'Session check failed' }))
      const session = probe.data
      if (typeof session.required !== 'boolean' || typeof session.authenticated !== 'boolean') {
        throw new Error('Session probe returned an invalid response')
      }
      setRequired(session.required)
      setBootstrapRequired(Boolean(session.bootstrapRequired))
      setBootstrapSecretRequired(Boolean(session.bootstrapSecretRequired))
      if (session.required && !session.authenticated) {
        realtimePausedRef.current = true
        pauseRealtimeClient()
        setStatus(session.authFileUnreadable ? 'auth-unreadable' : 'anonymous')
      } else {
        if (realtimePausedRef.current) {
          realtimePausedRef.current = false
          reconnectRealtimeClient()
        }
        setStatus('authenticated')
      }
    } catch {
      setStatus('unreachable')
    } finally {
      sessionProbeRef.current = null
    } })()
    sessionProbeRef.current = probeRequest
    return probeRequest
  }

  useEffect(() => {
    checkSession()
  }, [])

  // Put focus on a rejected field once its error has rendered, so a correction
  // can be typed at once even when the submit button was clicked or Enter was
  // pressed in another field. Focus the operator moved while waiting stays there.
  useEffect(() => {
    const id = rejectedFieldRef.current
    if (!id) return
    rejectedFieldRef.current = null
    const active = document.activeElement
    if (active && active !== document.body && active !== submitFocusRef.current) return
    document.getElementById(id)?.focus()
  }, [fieldErrors])

  const clearFieldErrors = (...keys) => {
    setFieldErrors(prev => {
      if (!keys.some(key => prev[key])) return prev
      const next = { ...prev }
      for (const key of keys) delete next[key]
      return next
    })
  }

  const login = async (event) => {
    event.preventDefault()
    if (submittingRef.current) return
    setError('')
    setFieldErrors({})
    if (bootstrapRequired && password !== confirm) {
      setFieldErrors({ confirm: 'Password and confirmation do not match.' })
      return
    }
    submittingRef.current = true
    submitFocusRef.current = document.activeElement
    setSubmitting(true)
    const headers = {}
    if (bootstrapRequired && bootstrapSecret) headers['X-Operator-Bootstrap'] = bootstrapSecret
    const send = bootstrapRequired ? apiPut : apiPost
    let result
    try {
      result = await send(bootstrapRequired ? '/api/auth/password' : '/api/auth/session', { password }, { headers, notifyUnauthorized: false })
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
    if (!result.ok) {
      if (result.status === 0) {
        setError('Could not reach the gateway. Your password was not checked — try again.')
        return
      }
      const fallback = bootstrapRequired
        ? 'Operator setup failed.'
        : result.status === 401
          ? 'That password was not accepted.'
          : formatHttpStatusError(result.status, { prefix: 'Sign-in failed' })
      const message = result.data?.error || fallback
      const rejectField = (field, id) => {
        rejectedFieldRef.current = id
        setFieldErrors({ [field]: message })
      }
      if (!bootstrapRequired && result.status === 401) {
        rejectField('password', 'operator-password')
      } else if (bootstrapRequired && bootstrapSecretRequired && (result.status === 401 || result.status === 403)) {
        rejectField('bootstrapSecret', 'operator-bootstrap-secret')
      } else if (bootstrapRequired && result.status === 400) {
        rejectField('password', 'operator-password')
      } else {
        setError(message)
      }
      return
    }
    setPassword('')
    setConfirm('')
    setBootstrapSecret('')
    setFieldErrors({})
    setRequired(true)
    setBootstrapRequired(false)
    realtimePausedRef.current = false
    reconnectRealtimeClient()
    setStatus('authenticated')
  }

  if (status === 'authenticated') return children
  if (status === 'loading') {
    return (
      <main className="min-h-dvh bg-gray-950 text-gray-100 flex items-center justify-center px-4">
        <div
          className="w-full max-w-sm rounded-xl border border-gray-700 bg-gray-900 p-8 text-center shadow-2xl"
          role="status"
          aria-live="polite"
        >
          <BrandMark showTitle={false} className="justify-center mb-3" iconClassName="w-8 h-8 shrink-0" />
          <PageHeader title="Critical Mass" className="justify-center" />
          <div
            className="mx-auto mt-6 h-7 w-7 animate-spin rounded-full border-2 border-gray-700 border-t-blue-500"
            aria-hidden="true"
          />
          <p className="mt-4 text-sm text-gray-400">Checking operator session…</p>
        </div>
      </main>
    )
  }

  if (status === 'unreachable') {
    return (
      <RecoveryCard
        title="Can't reach the gateway"
        message="critical-mass did not respond. Check that it is running, then try again."
        onRetry={checkSession}
      />
    )
  }

  if (status === 'auth-unreadable') {
    return (
      <RecoveryCard
        title="Operator auth file is unreadable"
        message="The gateway cannot read the saved operator password, so sign-in is off. On the gateway host, move data/operator-auth.json aside (do not delete it if it may hold a password you need), restart the gateway, then try again to set a new password."
        onRetry={checkSession}
      />
    )
  }

  return (
    <main className="min-h-dvh bg-gray-950 text-gray-100 flex items-center justify-center px-4">
      <form onSubmit={login} className="w-full max-w-md rounded-xl border border-gray-700 bg-gray-900 p-8 shadow-2xl">
        <BrandMark className="mb-3 text-lg font-bold text-white" iconClassName="w-7 h-7 shrink-0" />
        <PageHeader title={bootstrapRequired ? 'Set up operator access' : 'Operator sign-in'} />
        <p className="mt-2 text-sm text-gray-400">
          {bootstrapRequired
            ? bootstrapSecretRequired
              ? 'Enter a new operator password and the one-time bootstrap secret configured on the gateway host (OPERATOR_BOOTSTRAP_SECRET, or the data/operator-bootstrap-secret file in Docker).'
              : 'Create the first operator password from this local connection.'
            : required
            ? 'Enter the operator password managed on the Gateway page.'
            : 'Could not reach the gateway. Check that critical-mass is running, then retry.'}
        </p>
        {required && !bootstrapRequired && (
          <p className="mt-2 text-xs text-gray-400">
            This browser stays signed in for 30 days after each visit.
          </p>
        )}
        {bootstrapRequired && bootstrapSecretRequired && (
          <FormInput
            id="operator-bootstrap-secret"
            density="standard"
            className="mt-6"
            label="Bootstrap secret"
            type="password"
            autoComplete="off"
            value={bootstrapSecret}
            onChange={value => {
              setBootstrapSecret(value)
              clearFieldErrors('bootstrapSecret')
            }}
            error={fieldErrors.bootstrapSecret}
            errorRole="alert"
            required
            autoFocus
            readOnly={submitting}
          />
        )}
        <FormInput
          id="operator-password"
          density="standard"
          className={bootstrapRequired && bootstrapSecretRequired ? 'mt-4' : 'mt-6'}
          label={bootstrapRequired ? 'New password (min 8 characters)' : 'Password'}
          type="password"
          autoComplete={bootstrapRequired ? 'new-password' : 'current-password'}
          value={password}
          onChange={value => {
            setPassword(value)
            clearFieldErrors('password', 'confirm')
          }}
          error={fieldErrors.password}
          errorRole="alert"
          minLength={bootstrapRequired ? 8 : undefined}
          required
          autoFocus={!bootstrapSecretRequired}
          readOnly={submitting}
        />
        {bootstrapRequired && (
          <FormInput
            id="operator-password-confirm"
            density="standard"
            className="mt-4"
            label="Confirm password"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={value => {
              setConfirm(value)
              clearFieldErrors('confirm')
            }}
            error={fieldErrors.confirm}
            errorRole="alert"
            minLength={8}
            required
            readOnly={submitting}
          />
        )}
        {error && <StatusAlert tone="error" variant="inline" className="mt-3 text-sm">{error}</StatusAlert>}
        <Button type="submit" variant="primary" size="md" className="mt-6 w-full font-medium" loading={submitting} loadingLabel={bootstrapRequired ? 'Creating password…' : 'Signing in…'}>
          {bootstrapRequired ? 'Create operator password' : 'Sign in'}
        </Button>
      </form>
    </main>
  )
}
