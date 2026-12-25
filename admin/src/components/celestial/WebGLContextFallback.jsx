import Button from '../ui/Button'

export default function WebGLContextFallback({ onReload, compact = false }) {
  return (
    // eslint-disable-next-line no-restricted-syntax -- full-canvas WebGL fallback overlay with alert landmark
    <div
      role="alert"
      className={`pointer-events-auto absolute inset-0 z-10 flex flex-col items-center justify-center bg-gray-900/95 text-center ${compact ? 'gap-2 p-3' : 'gap-3 p-4'}`}
    >
      <p className={compact ? 'text-xs font-medium text-gray-200' : 'text-sm font-medium text-gray-200'}>
        3D graphics context was interrupted.
      </p>
      {!compact && (
        <p className="text-xs text-gray-400 max-w-xs">
          The browser paused WebGL rendering. Reload the 3D view or use the celestial data table below.
        </p>
      )}
      <Button variant="secondary" size="compact-xs" onClick={onReload}>
        Reload 3D view
      </Button>
    </div>
  )
}
