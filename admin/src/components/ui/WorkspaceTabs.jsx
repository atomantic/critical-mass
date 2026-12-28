import { useRef } from 'react'
import { TOUCH_TARGET_RESET } from './touchTarget'

const BADGE_TONES = {
  error: 'bg-red-900/60 text-red-300 border border-red-700/50',
  warning: 'bg-amber-900/50 text-amber-300 border border-amber-700/40',
  info: 'bg-blue-900/50 text-blue-300 border border-blue-700/40',
}

/**
 * Accessible horizontal workspace tab bar with keyboard navigation
 * (ArrowLeft / ArrowRight / Home / End), optional count badges, and an
 * optional right-aligned trailing slot (e.g., collapsed help toggle).
 */
export default function WorkspaceTabs({
  label,
  tabs,
  activeTab,
  onChange,
  idPrefix = 'workspace-tab',
  panelsMounted = true,
  trailing = null,
  className = '',
}) {
  const tabRefs = useRef([])

  const handleKeyDown = (event, index) => {
    let nextIndex = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    onChange(tabs[nextIndex].id)
    tabRefs.current[nextIndex]?.focus()
  }

  return (
    <div className={`border-b border-gray-700 flex items-end justify-between gap-3 ${className}`}>
      <div
        role="tablist"
        aria-label={label}
        className="flex flex-nowrap items-center gap-1 sm:gap-5 overflow-x-auto no-scrollbar min-w-0 flex-1 -mb-px"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTab
          const badge = tab.badge
          const badgeText = badge?.label ?? (badge?.count > 0 ? badge.count : null)
          return (
            <button
              key={tab.id}
              ref={el => { tabRefs.current[index] = el }}
              id={`${idPrefix}-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={panelsMounted ? isActive : false}
              aria-controls={panelsMounted ? `${idPrefix}-panel-${tab.id}` : undefined}
              tabIndex={isActive ? 0 : -1}
              onClick={() => onChange(tab.id)}
              onKeyDown={event => handleKeyDown(event, index)}
              className={`min-h-11 ${TOUCH_TARGET_RESET} shrink-0 whitespace-nowrap inline-flex items-center gap-2 px-2 sm:px-1 pb-2.5 pt-1 text-xs sm:text-sm font-medium border-b-2 transition-colors cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-400 rounded-t-sm ${
                isActive
                  ? 'border-blue-500 text-white'
                  // Forced colors paint the transparent border as a line, so drop it and keep the box height.
                  : 'border-transparent text-gray-400 hover:text-gray-200 hover:border-gray-600 forced-colors:border-b-0 forced-colors:pb-[calc(0.625rem+2px)]'
              }`}
            >
              <span>{tab.label}</span>
              {badgeText !== null && badgeText !== '' && (
                <span
                  aria-label={badge.ariaLabel}
                  className={`inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-2xs font-semibold leading-none ${BADGE_TONES[badge.tone] ?? BADGE_TONES.info}`}
                >
                  {badgeText}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {trailing && <div className="shrink-0 pb-1 flex items-center">{trailing}</div>}
    </div>
  )
}
