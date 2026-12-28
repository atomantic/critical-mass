import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { TablePaginationNav, useTablePagination } from '../src/components/ui/TablePagination'

const EXPECTED_FOCUS_CLASSES = [
  'focus-visible:outline-solid',
  'focus-visible:outline-2',
  'focus-visible:outline-blue-400',
]

afterEach(() => {
  cleanup()
})

function PaginationHarness({ rows, pageSize = 2, initialPage = 0, onPageChange }) {
  const [page, setPageState] = useState(initialPage)
  const setPage = (next) => {
    onPageChange?.(next)
    setPageState(next)
  }
  const { pageCount, safePage, from, visibleRows } = useTablePagination(rows, pageSize, page, setPage)
  return (
    <div>
      <output data-testid="state">{JSON.stringify({ page, pageCount, safePage, from, visibleRows })}</output>
      <TablePaginationNav
        caption="Orders"
        page={safePage}
        setPage={setPage}
        pageCount={pageCount}
        from={from}
        visibleLength={visibleRows.length}
        total={rows.length}
      />
    </div>
  )
}

describe('useTablePagination', () => {
  it('slices rows for the active page and advances via Previous/Next', () => {
    render(<PaginationHarness rows={['a', 'b', 'c', 'd', 'e']} pageSize={2} />)

    expect(JSON.parse(screen.getByTestId('state').textContent)).toEqual({
      page: 0,
      pageCount: 3,
      safePage: 0,
      from: 0,
      visibleRows: ['a', 'b'],
    })
    expect(screen.getByText('Rows 1 to 2 of 5')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Previous' }).getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('button', { name: 'Next' }).getAttribute('aria-disabled')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(JSON.parse(screen.getByTestId('state').textContent)).toEqual({
      page: 1,
      pageCount: 3,
      safePage: 1,
      from: 2,
      visibleRows: ['c', 'd'],
    })
    expect(screen.getByText('Rows 3 to 4 of 5')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(JSON.parse(screen.getByTestId('state').textContent)).toEqual({
      page: 2,
      pageCount: 3,
      safePage: 2,
      from: 4,
      visibleRows: ['e'],
    })
    expect(screen.getByText('Rows 5 to 5 of 5')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next' }).getAttribute('aria-disabled')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(JSON.parse(screen.getByTestId('state').textContent).safePage).toBe(1)
  })

  it('clamps safePage synchronously and syncs page state when rows shrink', () => {
    const onPageChange = vi.fn()
    const { rerender } = render(
      <PaginationHarness rows={['a', 'b', 'c', 'd', 'e']} pageSize={2} initialPage={2} onPageChange={onPageChange} />,
    )

    expect(JSON.parse(screen.getByTestId('state').textContent)).toEqual({
      page: 2,
      pageCount: 3,
      safePage: 2,
      from: 4,
      visibleRows: ['e'],
    })

    rerender(<PaginationHarness rows={['a', 'b', 'c']} pageSize={2} initialPage={2} onPageChange={onPageChange} />)
    expect(onPageChange).toHaveBeenCalledWith(1)
    expect(JSON.parse(screen.getByTestId('state').textContent)).toEqual({
      page: 1,
      pageCount: 2,
      safePage: 1,
      from: 2,
      visibleRows: ['c'],
    })
    expect(screen.getByText('Rows 3 to 3 of 3')).toBeTruthy()
  })

  it('clamps negative pages to 0 and handles empty rows', () => {
    const onPageChange = vi.fn()
    render(<PaginationHarness rows={[]} pageSize={10} initialPage={-2} onPageChange={onPageChange} />)
    expect(onPageChange).toHaveBeenCalledWith(0)
    expect(JSON.parse(screen.getByTestId('state').textContent)).toEqual({
      page: 0,
      pageCount: 1,
      safePage: 0,
      from: 0,
      visibleRows: [],
    })
    expect(screen.queryByRole('navigation')).toBeNull()
  })
})

describe('TablePaginationNav', () => {
  it('returns null when pageCount <= 1', () => {
    const { container } = render(
      <TablePaginationNav
        caption="Orders"
        page={0}
        setPage={() => {}}
        pageCount={1}
        from={0}
        visibleLength={2}
        total={2}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders an accessible navigation landmark with explicit focus-visible classes on both buttons', () => {
    const setPage = vi.fn()
    render(
      <TablePaginationNav
        caption="Samples"
        page={1}
        setPage={setPage}
        pageCount={3}
        from={10}
        visibleLength={10}
        total={25}
      />,
    )

    const nav = screen.getByRole('navigation', { name: 'Samples pages' })
    expect(within(nav).getByText('Rows 11 to 20 of 25')).toBeTruthy()

    const prev = within(nav).getByRole('button', { name: 'Previous' })
    const next = within(nav).getByRole('button', { name: 'Next' })
    for (const button of [prev, next]) {
      for (const cls of EXPECTED_FOCUS_CLASSES) {
        expect(button.className).toContain(cls)
      }
    }

    fireEvent.click(prev)
    expect(setPage).toHaveBeenCalledWith(0)
    fireEvent.click(next)
    expect(setPage).toHaveBeenCalledWith(2)
  })

  it('announces page counts with aria-live="polite" when showPageCount is enabled', () => {
    render(
      <TablePaginationNav
        caption="Transactions"
        page={0}
        setPage={() => {}}
        pageCount={1}
        from={0}
        visibleLength={5}
        total={5}
        showPageCount
        showWhenSinglePage
      />,
    )
    const statusText = screen.getByText('Rows 1 to 5 of 5 · Page 1 of 1')
    expect(statusText.getAttribute('aria-live')).toBe('polite')
  })
})
