import { useCallback, useEffect, useRef, useState } from 'react'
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
  fadeFrom = 'from-gray-900 via-gray-900/75',
  className = '',
}) {
  const tablistRef = useRef(null)
  const tabRefs = useRef([])
  const [canScrollRight, setCanScrollRight] = useState(false)

  const updateScrollCue = useCallback(() => {
    const el = tablistRef.current
    if (!el) return
    const hasOverflow = el.scrollWidth - el.clientWidth > 2
    const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 2
    const next = hasOverflow && !atEnd
    setCanScrollRight(prev => (prev === next ? prev : next))
  }, [])

  const scrollTabIntoView = useCallback((tabEl) => {
    const listEl = tablistRef.current
    if (!tabEl || !listEl) return
    const hasOverflow = listEl.scrollWidth - listEl.clientWidth > 2
    if (!hasOverflow) return
    const listRect = listEl.getBoundingClientRect()
    const tabRect = tabEl.getBoundingClientRect()
    if (tabRect.width > 0 && listRect.width > 0) {
      const gutter = 16
      if (tabRect.left < listRect.left) {
        listEl.scrollLeft -= (listRect.left - tabRect.left) + gutter
      } else if (tabRect.right > listRect.right) {
        listEl.scrollLeft += (tabRect.right - listRect.right) + gutter
      }
    } else if (typeof tabEl.scrollIntoView === 'function') {
      tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    updateScrollCue()
  }, [updateScrollCue])

  useEffect(() => {
    const listEl = tablistRef.current
    if (!listEl) return undefined
    const rafId = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(updateScrollCue)
      : null
    if (rafId === null) updateScrollCue()

    let observer = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollCue)
      observer.observe(listEl)
    }
    window.addEventListener('resize', updateScrollCue)
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      observer?.disconnect()
      window.removeEventListener('resize', updateScrollCue)
    }
  }, [tabs, updateScrollCue])

  useEffect(() => {
    const activeIndex = tabs.findIndex(tab => tab.id === activeTab)
    if (activeIndex >= 0) {
      scrollTabIntoView(tabRefs.current[activeIndex])
    }
  }, [activeTab, tabs, scrollTabIntoView])

  const handleKeyDown = (event, index) => {
    let nextIndex = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    onChange(tabs[nextIndex].id)
    const nextTabEl = tabRefs.current[nextIndex]
    nextTabEl?.focus()
    scrollTabIntoView(nextTabEl)
  }

  return (
    <div className={`border-b border-gray-700 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-1 sm:gap-3 ${className}`}>
      {trailing && (
        <div className="flex justify-end items-center sm:order-last sm:shrink-0 sm:pb-1">
          {trailing}
        </div>
      )}
      <div className="relative min-w-0 flex-1">
        <div
          ref={tablistRef}
          role="tablist"
          aria-label={label}
          onScroll={updateScrollCue}
          className="flex flex-nowrap items-center gap-1 sm:gap-5 overflow-x-auto no-scrollbar min-w-0 -mb-px pr-8 sm:pr-0"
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
                onFocus={() => scrollTabIntoView(tabRefs.current[index])}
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
        {canScrollRight && (
          <div
            aria-hidden="true"
            data-testid="workspace-tabs-scroll-fade"
            className={`pointer-events-none absolute top-0 right-0 bottom-px w-10 bg-gradient-to-l ${fadeFrom} to-transparent sm:hidden`}
          />
        )}
      </div>
    </div>
  )
}
