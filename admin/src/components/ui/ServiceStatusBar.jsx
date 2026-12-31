const SERVICE_INDICATORS = {
  running: {
    label: 'Running',
    dot: 'bg-green-500 motion-safe:animate-pulse',
    badge: 'bg-green-900/40 border-green-700/60 text-green-300',
  },
  stopped: {
    label: 'Stopped',
    dot: 'bg-gray-400',
    badge: 'bg-gray-700/60 border-gray-600/60 text-gray-300',
  },
  starting: {
    label: 'Starting',
    dot: 'bg-amber-500 motion-safe:animate-pulse',
    badge: 'bg-amber-900/40 border-amber-700/60 text-amber-300',
  },
  loading: {
    label: 'Loading',
    dot: 'bg-amber-400 motion-safe:animate-pulse',
    badge: 'bg-amber-900/40 border-amber-700/60 text-amber-300',
  },
}

const CONNECTION_INDICATORS = {
  live: { label: 'Live', dot: 'bg-blue-500', text: 'text-gray-300' },
  offline: { label: 'Offline', dot: 'bg-red-500', text: 'text-red-300' },
}

function ServiceIndicator({ state, label }) {
  const indicator = SERVICE_INDICATORS[state]
  if (!indicator) return null
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-sm border text-xs font-medium ${indicator.badge}`}>
      <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${indicator.dot}`} />
      <span>{label ?? indicator.label}</span>
    </span>
  )
}

function ConnectionIndicator({ state, label }) {
  const indicator = CONNECTION_INDICATORS[state]
  if (!indicator) return null
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${indicator.text}`}>
      <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${indicator.dot}`} />
      <span>{label ?? `Stream: ${indicator.label}`}</span>
    </span>
  )
}

export default function ServiceStatusBar({
  serviceState, connectionState, serviceLabel, connectionLabel, actions, children, className = '', actionsClassName = '',
}) {
  const hasService = Boolean(SERVICE_INDICATORS[serviceState])
  const hasConnection = Boolean(CONNECTION_INDICATORS[connectionState])
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`}>
      <div role="status" className="flex flex-wrap items-center gap-3 text-xs md:text-sm empty:hidden">
        {hasService && <ServiceIndicator state={serviceState} label={serviceLabel} />}
        {hasService && hasConnection && <span aria-hidden="true" className="h-4 w-px bg-gray-700" />}
        {hasConnection && <ConnectionIndicator state={connectionState} label={connectionLabel} />}
      </div>
      {children}
      {actions && <div className={`flex flex-wrap items-center gap-2 ${actionsClassName}`}>{actions}</div>}
    </div>
  )
}
