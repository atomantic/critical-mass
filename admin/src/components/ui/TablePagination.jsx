import { useEffect } from 'react'
import Button from './Button'

const FOCUS_RING = 'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400'

/**
 * Clamps client-side table pagination synchronously during render when `rows`
 * shrinks, syncs out-of-range `page` state in an effect, and returns the
 * visible row slice for the current page.
 */
// eslint-disable-next-line react-refresh/only-export-components -- pagination hook co-located with TablePaginationNav
export function useTablePagination(rows, pageSize, page, setPage) {
  const safePageSize = Math.max(1, pageSize)
  const pageCount = Math.max(1, Math.ceil(rows.length / safePageSize))
  const safePage = Math.max(0, Math.min(page, pageCount - 1))

  useEffect(() => {
    if (page !== safePage) setPage?.(safePage)
  }, [page, safePage, setPage])

  const from = safePage * safePageSize
  const visibleRows = rows.slice(from, from + safePageSize)

  return { pageCount, safePage, from, visibleRows }
}

/**
 * Accessible Previous / Next pagination landmark for client-side tables.
 * Hidden when all rows fit on a single page.
 */
export function TablePaginationNav({
  caption,
  page,
  setPage,
  pageCount,
  from,
  visibleLength,
  total,
  showPageCount = false,
  showWhenSinglePage = false,
  className = '',
}) {
  if (!showWhenSinglePage && pageCount <= 1) return null
  const summary = showPageCount
    ? `Rows ${from + 1} to ${from + visibleLength} of ${total} · Page ${page + 1} of ${pageCount}`
    : `Rows ${from + 1} to ${from + visibleLength} of ${total}`

  return (
    <nav aria-label={`${caption} pages`} className={`flex flex-wrap items-center gap-2 mt-1 text-xs text-gray-400 ${className}`.trim()}>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        className={FOCUS_RING}
        // aria-disabled, not disabled: arriving on the first page keeps focus here.
        aria-disabled={page === 0 || undefined}
        onClick={() => setPage(page - 1)}
      >
        Previous
      </Button>
      <span aria-live={showPageCount ? 'polite' : undefined}>{summary}</span>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        className={FOCUS_RING}
        aria-disabled={page >= pageCount - 1 || undefined}
        onClick={() => setPage(page + 1)}
      >
        Next
      </Button>
    </nav>
  )
}
