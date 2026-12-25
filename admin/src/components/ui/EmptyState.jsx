import Button from './Button'

/**
 * Shared empty-state panel with a title, optional supporting description,
 * and optional action button (or custom action node).
 */
export default function EmptyState({
  title,
  description,
  action,
  actionLabel,
  onAction,
  actionVariant = 'secondary',
  actionSize = 'compact',
  actionDisabled = false,
  className = '',
}) {
  return (
    <div className={`text-center py-8 px-4 flex flex-col items-center justify-center gap-2 ${className}`}>
      <p className="text-sm font-medium text-gray-200">{title}</p>
      {description && <p className="text-xs text-gray-400 max-w-md">{description}</p>}
      {action ? (
        <div className="mt-2">{action}</div>
      ) : actionLabel && onAction ? (
        <div className="mt-2">
          <Button
            variant={actionVariant}
            size={actionSize}
            touchTarget="always"
            disabled={actionDisabled}
            onClick={onAction}
          >
            {actionLabel}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
