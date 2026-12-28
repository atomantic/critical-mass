import { useId, useMemo, useState, useSyncExternalStore } from 'react'
import { partitionBanners } from '../../utils/bannerPriority.mjs'
import { BannerStackContext, createBannerStackStore, useBannerStackStore } from './bannerStackStore'
import Button from './Button'
import { Chevron } from './CollapsibleSection'

const EMPTY_PARTITION = { visible: [], hidden: [] }

export function BannerStackProvider({ children }) {
  const [store] = useState(() => createBannerStackStore())
  return (
    <BannerStackContext value={store}>
      {children}
    </BannerStackContext>
  )
}

export function BannerStack({ items, maxVisible = 2, className = 'mb-4' }) {
  const [expanded, setExpanded] = useState(false)
  const overflowId = useId()
  const { visible, hidden } = useMemo(
    () => (items && items.length > 0 ? partitionBanners(items, maxVisible) : EMPTY_PARTITION),
    [items, maxVisible],
  )

  if (visible.length === 0 && hidden.length === 0) return null

  const hiddenCount = hidden.length
  const hiddenSummary = hidden.map(item => item.label).filter(Boolean).join(', ')

  return (
    <section aria-label="Active Alerts" className={`space-y-2.5 ${className}`.trim()}>
      {visible.map(item => (
        <div key={item.id}>{item.element}</div>
      ))}

      {hiddenCount > 0 && (
        <>
          <div className="bg-gray-900/90 border border-gray-700/80 rounded-md px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-300">
            <span>
              +{hiddenCount} more {hiddenCount === 1 ? 'alert' : 'alerts'}
              {hiddenSummary ? ` (${hiddenSummary})` : ''}
            </span>
            <Button
              type="button"
              variant="quiet"
              size="xs"
              aria-expanded={expanded}
              aria-controls={overflowId}
              onClick={() => setExpanded(prev => !prev)}
              className="inline-flex items-center gap-1.5 text-gray-200 hover:text-white font-medium"
            >
              <span>{expanded ? 'Show fewer' : 'Show all'}</span>
              <Chevron open={expanded} />
            </Button>
          </div>
          {expanded && (
            <div id={overflowId} className="space-y-2.5">
              {hidden.map(item => (
                <div key={item.id}>{item.element}</div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}

export function BannerStackSlot({ maxVisible = 2, className = 'mb-4' }) {
  const store = useBannerStackStore()
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  )
  return <BannerStack items={snapshot.items} maxVisible={maxVisible} className={className} />
}

export default BannerStack
