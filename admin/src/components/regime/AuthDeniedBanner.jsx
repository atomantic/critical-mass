import Button from '../ui/Button'
import StatusAlert from '../ui/StatusAlert'
import React from 'react'

function AuthDeniedBanner({ health, handleResumeFromAuthDenied, resumingAuth }) {
  return (
    <>
      {health.mode === 'AUTH_DENIED' && (
        <StatusAlert
          tone="error"
          className="bg-red-900/40 border-red-600/60 px-4 py-3"
          icon={<span className="text-red-400 text-xl" aria-hidden="true">🔑</span>}
          title="API key denied — trading paused"
          description="The exchange rejected the API key (commonly the server IP is not on the key's allowlist). New orders are halted; existing orders are left untouched. Allowlist the IP, then resume — the engine also auto-resumes once an API call succeeds again."
          action={(
            <Button
              onClick={handleResumeFromAuthDenied}
              disabled={resumingAuth}
              variant="destructive" size="compact-xs" className="shrink-0 font-medium"
            >
              {resumingAuth ? 'Resuming…' : 'Resume'}
            </Button>
          )}
        >
          {health.reason && (
            <div className="text-red-400/80 text-2xs mt-1 font-mono break-all">{health.reason}</div>
          )}
        </StatusAlert>
      )}
    </>
  )
}

export default React.memo(AuthDeniedBanner)
