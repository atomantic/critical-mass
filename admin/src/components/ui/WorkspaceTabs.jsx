import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { Link } from '../../lib/router'
import useMinWidth from '../../hooks/useMinWidth'
import StatusBadge from './StatusBadge'
import { TOUCH_TARGET_RESET } from './touchTarget'

const SCROLL_FADE_WIDTH = 40

const BADGE_TONES = {
  error: 'bg-red-900/60 text-red-300 border border-red-700/50',
  warning: 'bg-amber-900/50 text-amber-300 border border-amber-700/40',
  info: 'bg-blue-900/50 text-blue-300 border border-blue-700/40',
}

function getBadgeText(badge) {
  const badgeText = badge?.label ?? (badge?.count > 0 ? badge.count : null)
  return badgeText === null || badgeText === '' ? null : badgeText
}

function getBadgeLayoutKey(badge) {
  const badgeText = getBadgeText(badge)
  if (badgeText === null) return ''
  if (badge.appearance) {
    return `${badgeText}\u0002${badge.appearance}\u0002${badge.size ?? 'compact'}`
  }
  return `${badgeText}\u0002\u0002`
}

/**
 * Accessible horizontal workspace tab bar with keyboard navigation
 * (ArrowLeft / ArrowRight / Home / End), optional count badges, and an
 * optional right-aligned trailing slot (e.g., collapsed help toggle).
 */
const WorkspaceTabs = memo(function WorkspaceTabs({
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
  const isDesktop = useMinWidth(640)
  const tablistRef = useRef(null)
  const tabRefs = useRef([])
  const [canScrollRight, setCanScrollRight] = useState(false)

  const updateScrollCue = useCallback(() => {
    const el = tablistRef.current
    if (!el) return
    const hasOverflow = el.scrollWidth - el.clientWidth > 2
    const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 2
    const next = !isDesktop && hasOverflow && !atEnd
    setCanScrollRight(prev => (prev === next ? prev : next))
  }, [isDesktop])

  const scrollTabIntoView = useCallback((tabEl) => {
    const listEl = tablistRef.current
    if (!tabEl || !listEl) return
    const hasOverflow = listEl.scrollWidth - listEl.clientWidth > 2
    if (!hasOverflow) return
    const listRect = listEl.getBoundingClientRect()
    const tabRect = tabEl.getBoundingClientRect()
    if (tabRect.width > 0 && listRect.width > 0) {
      const gutter = 8
      const rightInset = !isDesktop ? SCROLL_FADE_WIDTH : 0
      const visibleRight = listRect.right - rightInset
      const maxScroll = Math.max(0, listEl.scrollWidth - listEl.clientWidth)
      if (tabRect.left < listRect.left) {
        listEl.scrollLeft = Math.max(0, listEl.scrollLeft - (listRect.left - tabRect.left) - gutter)
      } else if (tabRect.right > visibleRight) {
        const desiredDelta = (tabRect.right - visibleRight) + gutter
        const maxDeltaBeforeClippingLeft = Math.max(0, tabRect.left - listRect.left)
        listEl.scrollLeft = Math.min(maxScroll, listEl.scrollLeft + Math.min(desiredDelta, maxDeltaBeforeClippingLeft))
      }
    } else if (typeof tabEl.scrollIntoView === 'function') {
      tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    updateScrollCue()
  }, [isDesktop, updateScrollCue])

  const isLinkNav = tabs.some(tab => typeof tab.to === 'string')
  const tabsLayoutKey = `${isLinkNav ? 'nav' : 'tabs'}\u0001${tabs
    .map(tab => `${tab.id}\u0000${tab.label ?? ''}\u0000${isLinkNav && typeof tab.to === 'string' ? 'link' : 'button'}\u0000${getBadgeLayoutKey(tab.badge)}`)
    .join('\u0001')}`
  const activeIndex = tabs.findIndex(tab => tab.id === activeTab)

  useEffect(() => {
    const listEl = tablistRef.current
    const expectedTag = isLinkNav ? 'NAV' : 'DIV'
    if (!listEl || listEl.tagName !== expectedTag) return undefined
    let observer = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollCue)
      observer.observe(listEl)
    }
    window.addEventListener('resize', updateScrollCue)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateScrollCue)
    }
  }, [isLinkNav, updateScrollCue])

  useEffect(() => {
    if (!tablistRef.current || tabsLayoutKey === null) return undefined
    const rafId = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(updateScrollCue)
      : null
    if (rafId === null) updateScrollCue()
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
    }
  }, [tabsLayoutKey, updateScrollCue])

  useEffect(() => {
    if (activeIndex < 0 || activeTab === undefined || tabsLayoutKey === null) return
    scrollTabIntoView(tabRefs.current[activeIndex])
  }, [activeTab, activeIndex, tabsLayoutKey, scrollTabIntoView])

  const handleKeyDown = (event, index) => {
    let nextIndex = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    if (!isLinkNav) {
      onChange?.(tabs[nextIndex].id)
    }
    const nextTabEl = tabRefs.current[nextIndex]
    nextTabEl?.focus()
    scrollTabIntoView(nextTabEl)
  }

  const trailingSlot = trailing && (
    <div className="flex justify-end items-center sm:shrink-0 sm:pb-1">
      {trailing}
    </div>
  )

  const renderBadge = (badge) => {
    const badgeText = getBadgeText(badge)
    if (badgeText === null) return null
    if (badge.appearance) {
      return (
        <StatusBadge
          tone={badge.tone}
          appearance={badge.appearance}
          size={badge.size ?? 'compact'}
          aria-label={badge.ariaLabel}
        >
          {badgeText}
        </StatusBadge>
      )
    }
    return (
      <span
        aria-label={badge.ariaLabel}
        className={`inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-2xs font-semibold leading-none ${BADGE_TONES[badge.tone] ?? BADGE_TONES.info}`}
      >
        {badgeText}
      </span>
    )
  }

  const ListTag = isLinkNav ? 'nav' : 'div'
  const listRoleProps = isLinkNav ? {} : { role: 'tablist' }

  return (
    <div className={`border-b border-gray-700 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-1 sm:gap-3 ${className}`}>
      {!isDesktop && trailingSlot}
      <div className="relative min-w-0 flex-1">
        <ListTag
          ref={tablistRef}
          {...listRoleProps}
          aria-label={label}
          onScroll={updateScrollCue}
          className="flex flex-nowrap items-center gap-1 sm:gap-5 overflow-x-auto no-scrollbar min-w-0 -mb-px"
        >
          {tabs.map((tab, index) => {
            const isActive = tab.id === activeTab
            const itemClassName = `min-h-11 ${TOUCH_TARGET_RESET} shrink-0 whitespace-nowrap inline-flex items-center gap-2 px-2 sm:px-1 pb-2.5 pt-1 text-xs sm:text-sm font-medium border-b-2 transition-colors cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-400 rounded-t-sm ${
              isActive
                ? 'border-blue-500 text-white'
                // Forced colors paint the transparent border as a line, so drop it and keep the box height.
                : 'border-transparent text-gray-400 hover:text-gray-200 hover:border-gray-600 forced-colors:border-b-0 forced-colors:pb-[calc(0.625rem+2px)]'
            }`

            if (isLinkNav && typeof tab.to === 'string') {
              return (
                <Link
                  key={tab.id}
                  ref={el => { tabRefs.current[index] = el }}
                  id={`${idPrefix}-${tab.id}`}
                  to={tab.to}
                  aria-current={isActive ? 'page' : undefined}
                  onFocus={() => scrollTabIntoView(tabRefs.current[index])}
                  onKeyDown={event => handleKeyDown(event, index)}
                  className={itemClassName}
                >
                  <span>{tab.label}</span>
                  {renderBadge(tab.badge)}
                </Link>
              )
            }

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
                onClick={() => onChange?.(tab.id)}
                onFocus={() => scrollTabIntoView(tabRefs.current[index])}
                onKeyDown={event => handleKeyDown(event, index)}
                className={itemClassName}
              >
                <span>{tab.label}</span>
                {renderBadge(tab.badge)}
              </button>
            )
          })}
        </ListTag>
        {canScrollRight && (
          <div
            aria-hidden="true"
            data-testid="workspace-tabs-scroll-fade"
            className={`pointer-events-none absolute top-0 right-0 bottom-px w-10 bg-linear-to-l ${fadeFrom} to-transparent sm:hidden`}
          />
        )}
      </div>
      {isDesktop && trailingSlot}
    </div>
  )
})

export default WorkspaceTabs
