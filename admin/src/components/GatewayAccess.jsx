import LoadingState from './ui/LoadingState'
import RetryBanner from './ui/RetryBanner'
import PageHeader from './ui/PageHeader'
import Button from './ui/Button'
import ConfirmDialog from './ui/ConfirmDialog'
import { useEffect, useState } from 'react'
import { Link } from '../lib/router'
import { KeyRound, RotateCcw, ScrollText } from './icons'
import { apiDelete, apiGet, apiPost, apiPut, describeMutationFailure } from '../utils/apiClient'
import { useNotify } from './useToast'

export default function GatewayAccess() {
  const [required, setRequired] = useState(null)
  const [statusError, setStatusError] = useState(false)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [saving, setSaving] = useState(false)
  // Form validation stays inline next to the form; request results are toasts.
  const [validationError, setValidationError] = useState(null)
  const notify = useNotify()
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState('')

  const handleRestart = async () => {
    setRestartError('')
    setRestarting(true)
    try {
      const res = await apiPost('/api/gateway/restart')
      if (!res.ok || res.data?.success !== true) {
        setRestartError(describeMutationFailure(res, 'Restart request failed'))
        return
      }
      setConfirmRestart(false)
      notify('info', 'Gateway restart requested — reconnecting shortly.')
    } catch (err) {
      setRestartError(err.message || 'Restart request failed')
    } finally {
      setRestarting(false)
    }
  }

  const refresh = async () => {
    setRequired(null)
    setStatusError(false)
    const result = await apiGet('/api/auth/session')
    if (result.ok) setRequired(true)
    else setStatusError(true)
  }

  useEffect(() => { refresh() }, [])

  const handleSet = async (event) => {
    event.preventDefault()
    setValidationError(null)
    if (password !== confirm) {
      setValidationError('Password and confirmation do not match')
      return
    }
    setSaving(true)
    try {
      const result = await apiPut('/api/auth/password', { password, currentPassword }, { notifyUnauthorized: false })
      if (result.ok) {
        setRequired(true)
        setPassword('')
        setConfirm('')
        setCurrentPassword('')
        notify('success', 'Password changed.')
      } else {
        notify('error', result.error || 'Could not save password')
      }
    } finally {
      setSaving(false)
    }
  }

  const handleSignOut = async () => {
    // The server answers 204, so an empty reply is the success case.
    const result = await apiDelete('/api/auth/session', { allowEmpty: true })
    if (result.ok) window.location.reload()
    else notify('error', `Sign out failed: ${result.error}`)
  }

  return (
    <div className="space-y-4">
      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <PageHeader
          className="mb-1"
          title={<><KeyRound size={16} aria-hidden="true" className="mr-2 inline text-blue-400" />Gateway access</>}
          description={<>
            Gateway APIs always require operator authentication. The password is stored as a hash in <code className="text-gray-300">data/operator-auth.json</code>, not as an environment variable.
            {' '}Authenticated browsers stay signed in for 30 days after each visit.
          </>}
        />
      </div>

      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold">Operator password</h2>
          {required === null
            ? <LoadingState as="span" message="Checking…" className="text-xs font-mono" />
            : <span className="text-xs font-mono text-green-400">Password set</span>}
        </div>

        {required === null ? (
          statusError ? (
            <RetryBanner variant="inline" message="Could not read gateway status — reload to retry." onRetry={refresh} size="compact" />
          ) : null
        ) : (
        <>

        {validationError && (
          <div role="alert" className="mb-3 text-sm rounded px-3 py-2 bg-red-900/30 text-red-300">
            {validationError}
          </div>
        )}

        <form onSubmit={handleSet} className="space-y-3">
          <div>
            <label htmlFor="current-password" className="text-xs text-gray-400 block mb-1">Current password</label>
            <input
              id="current-password"
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoComplete="current-password"
              required
              className="w-full bg-gray-900 border border-gray-700 rounded-sm px-3 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500"
            />
          </div>
          <div>
            <label htmlFor="new-password" className="text-xs text-gray-400 block mb-1">New password (min 8 characters)</label>
            <input
              id="new-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              className="w-full bg-gray-900 border border-gray-700 rounded-sm px-3 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500"
              required
              minLength={8}
            />
          </div>
          <div>
            <label htmlFor="confirm-password" className="text-xs text-gray-400 block mb-1">Confirm</label>
            <input
              id="confirm-password"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              className="w-full bg-gray-900 border border-gray-700 rounded-sm px-3 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500"
              required
              minLength={8}
            />
          </div>
          <div className="flex gap-2">
            <Button
              type="submit"
              disabled={saving}
              variant="primary" size="compact" className="font-medium"
            >
              {saving ? 'Saving...' : 'Change password'}
            </Button>
            <Button
              type="button"
              onClick={handleSignOut}
              variant="secondary" size="compact" className="ml-auto"
            >
              Sign out
            </Button>
          </div>
        </form>
        </>
        )}
      </div>

      <div className="bg-gray-800 rounded-lg p-4 border border-gray-700 flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Restart gateway</h2>
          <p className="text-xs text-gray-400">Restarts the gateway server. Open dashboards briefly disconnect.</p>
        </div>
        <Button
          onClick={() => { setRestartError(''); setConfirmRestart(true) }}
          variant="secondary" size="compact" touchTarget="always" className="shrink-0 gap-1.5"
        >
          <RotateCcw size={14} aria-hidden="true" />
          Restart gateway
        </Button>
      </div>

      {confirmRestart && (
        <ConfirmDialog
          title="Restart the gateway?"
          description="This restarts the Critical Mass gateway server (critical-mass) via PM2. Active dashboards will briefly disconnect."
          variant="danger"
          confirmLabel="Restart gateway"
          busyLabel="Restarting..."
          touchTarget="always"
          busy={restarting}
          error={restartError}
          onConfirm={handleRestart}
          onClose={() => setConfirmRestart(false)}
        />
      )}

      <Link
        to="/gateway/logs"
        className="flex items-center gap-2 bg-gray-800 hover:bg-gray-700 rounded-lg p-4 border border-gray-700 text-sm text-gray-300"
      >
        <ScrollText size={16} className="text-gray-400" />
        Gateway logs
      </Link>
    </div>
  )
}
