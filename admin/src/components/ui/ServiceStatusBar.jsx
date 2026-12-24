const INDICATORS = {
  running: { label: 'Running', dot: 'bg-green-500 motion-safe:animate-pulse', text: 'text-green-400' },
  stopped: { label: 'Stopped', dot: 'bg-gray-500', text: 'text-gray-400' },
  starting: { label: 'Starting', dot: 'bg-amber-500 motion-safe:animate-pulse', text: 'text-amber-400' },
  loading: { label: 'Loading', dot: 'bg-amber-400 motion-safe:animate-pulse', text: 'text-amber-400' },
  live: { label: 'Live', dot: 'bg-blue-500', text: 'text-blue-400' },
  offline: { label: 'Offline', dot: 'bg-red-500', text: 'text-red-400' },
}

function Indicator({ state, label }) {
  const indicator = INDICATORS[state]
  if (!indicator) return null
  return (
    <span className={`inline-flex items-center gap-1.5 ${indicator.text}`}>
      <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${indicator.dot}`} />
      <span>{label ?? indicator.label}</span>
    </span>
  )
}

export default function ServiceStatusBar({
  serviceState, connectionState, serviceLabel, connectionLabel, actions, children, className = '', actionsClassName = '',
}) {
  return (
    <div className={`flex flex-wrap items-center gap-3 ${className}`}>
      <div role="status" className="flex flex-wrap items-center gap-3 text-xs md:text-sm">
        <Indicator state={serviceState} label={serviceLabel} />
        <Indicator state={connectionState} label={connectionLabel} />
      </div>
      {children}
      {actions && <div className={`flex flex-wrap items-center gap-2 ${actionsClassName}`}>{actions}</div>}
    </div>
  )
}
