import PageHeader from './ui/PageHeader'
import Card from './ui/Card'
import Button from './ui/Button'
import DestructiveConfirmation from './ui/DestructiveConfirmation'
import { FormInput } from './ui/FormControls'
import { useState } from 'react'
import { Link } from '../lib/router'
import { KeyRound, RotateCcw, ScrollText } from './icons'
import { apiDelete, apiPost, apiPut, describeMutationFailure } from '../utils/apiClient'
import { useNotify } from './useToast'

export default function GatewayAccess() {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [saving, setSaving] = useState(false)
  // Form validation stays inline next to the form; request results are toasts.
  const [validationError, setValidationError] = useState(null)
  const notify = useNotify()
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [signingOut, setSigningOut] = useState(false)

  const handleRestart = async () => {
    const res = await apiPost('/api/gateway/restart')
    if (!res.ok || res.data?.success !== true) {
      throw new Error(describeMutationFailure(res, 'Restart request failed'))
    }
    notify('info', 'Gateway restart requested — reconnecting shortly.')
  }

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
    setSigningOut(true)
    try {
      // The server answers 204, so an empty reply is the success case.
      const result = await apiDelete('/api/auth/session', { allowEmpty: true })
      if (result.ok) {
        window.location.reload()
        return
      }
      notify('error', `Sign out failed: ${result.error}`)
      setSigningOut(false)
    } catch {
      setSigningOut(false)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title={<><KeyRound size={16} aria-hidden="true" className="mr-2 inline text-blue-400" />Gateway access</>}
        documentTitle="Gateway access"
        description={<>
          Gateway APIs always require operator authentication. The password is stored as a hash in <code className="text-gray-300">data/operator-auth.json</code>, not as an environment variable.
          {' '}Authenticated browsers stay signed in for 30 days after each visit.
        </>}
      />

      <Card>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold">Operator password</h2>
          <span className="text-xs font-mono text-green-400">Password set</span>
        </div>

        {validationError && (
          <div role="alert" className="mb-3 text-sm rounded px-3 py-2 bg-red-900/30 text-red-300">
            {validationError}
          </div>
        )}

        <form onSubmit={handleSet} className="space-y-3">
          <FormInput
            id="current-password"
            density="standard"
            type="password"
            label="Current password"
            value={currentPassword}
            onChange={setCurrentPassword}
            autoComplete="current-password"
            required
          />
          <FormInput
            id="new-password"
            density="standard"
            type="password"
            label="New password (min 8 characters)"
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
            required
            minLength={8}
          />
          <FormInput
            id="confirm-password"
            density="standard"
            type="password"
            label="Confirm"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
            required
            minLength={8}
          />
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
              loading={signingOut}
              variant="secondary" size="compact" className="ml-auto"
            >
              Sign out
            </Button>
          </div>
        </form>
      </Card>

      <Card className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Restart gateway</h2>
          <p className="text-xs text-gray-400">Restarts the gateway server. Open dashboards briefly disconnect.</p>
        </div>
        <Button
          onClick={() => setConfirmRestart(true)}
          variant="secondary" size="compact" touchTarget="always" className="shrink-0 gap-1.5"
        >
          <RotateCcw size={14} aria-hidden="true" />
          Restart gateway
        </Button>
      </Card>

      {confirmRestart && (
        <DestructiveConfirmation
          title="Restart the gateway?"
          confirmLabel="Restart gateway"
          busyLabel="Restarting..."
          onConfirm={handleRestart}
          onClose={() => setConfirmRestart(false)}
        >
          This restarts the Critical Mass gateway server (critical-mass) via PM2. Active dashboards will briefly disconnect.
        </DestructiveConfirmation>
      )}

      <Card
        as={Link}
        to="/gateway/logs"
        className="flex items-center gap-2 hover:bg-gray-700 text-sm text-gray-300"
      >
        <ScrollText size={16} className="text-gray-400" />
        Gateway logs
      </Card>
    </div>
  )
}
