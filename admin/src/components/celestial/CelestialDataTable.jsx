import { useEffect, useMemo, useState } from 'react'
import Button from '../ui/Button'
import { TABLE_PAGE_SIZE } from '../charts/chartDataText'
import { quoteFormatters, formatAsset } from '../../utils/format.mjs'
import { pnlColorClass } from '../../utils/pnlFormat.mjs'
import { unrealizedAt } from '../../../../shared/mark-to-market.mjs'
import { TIER_EMOJIS, getOrderNotional } from './celestialConstants'
import { sortCelestialBodies } from './orbitLayout'
import { useLivePriceValue } from './livePrice'
import { useNow } from '../../hooks/useNow'
import { bodyBirth, formatBodyAge, formatTargetMode } from './celestialBodyFormat'

const EMPTY = []
const FOCUS_RING = 'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-blue-400'

function PaginationNav({ caption, page, setPage, pageCount, from, visibleLength, total }) {
  if (pageCount <= 1) return null
  return (
    <nav aria-label={`${caption} pages`} className="flex items-center gap-2 mt-1 text-xs text-gray-400">
      <Button
        type="button"
        variant="secondary"
        size="xs"
        className={FOCUS_RING}
        disabled={page === 0}
        onClick={() => setPage(page - 1)}
      >
        Previous
      </Button>
      <span>Rows {from + 1} to {from + visibleLength} of {total}</span>
      <Button
        type="button"
        variant="secondary"
        size="xs"
        className={FOCUS_RING}
        disabled={page >= pageCount - 1}
        onClick={() => setPage(page + 1)}
      >
        Next
      </Button>
    </nav>
  )
}

function BodiesTable({
  bodies,
  maxUsdcDeployed,
  baseCurrency,
  quoteCurrency,
  livePrice,
  highlightedBodyId,
  onHighlightBody,
  onBodySelect,
  selectedTpOrderId,
  pageSize,
  page,
  setPage,
}) {
  const liveTickPrice = useLivePriceValue(livePrice)
  const now = useNow()
  const { formatMoney, formatPrice, quoteLabel } = quoteFormatters(quoteCurrency)

  const pageCount = Math.max(1, Math.ceil(bodies.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  useEffect(() => {
    if (page !== safePage) setPage(safePage)
  }, [page, safePage, setPage])

  const from = safePage * pageSize
  const visible = bodies.slice(from, from + pageSize)
  const showActions = Boolean(onHighlightBody || onBodySelect)
  const caption = `Celestial bodies (${bodies.length})`

  return (
    <div className="mt-2">
      <div className="overflow-x-auto max-h-64 overflow-y-auto">
        <table className="w-full text-xs text-left text-gray-300">
          <caption className="text-left text-gray-400 mb-1">{caption}</caption>
          <thead className="text-gray-400">
            <tr>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Body</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Quantity ({baseCurrency})</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Cost ({quoteLabel})</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Avg Price</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Unrealized PnL</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Take Profit</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Target Mode</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Buys</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Age</th>
              {showActions && <th scope="col" className="pr-2 py-1 font-medium whitespace-nowrap">Actions</th>}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={showActions ? 10 : 9} className="py-1 text-gray-400">No celestial bodies</td>
              </tr>
            ) : visible.map((body, index) => {
              const tierLabel = body.tier.replace('_', ' ')
              const emoji = TIER_EMOJIS[body.tier] || ''
              const capitalPct = maxUsdcDeployed > 0
                ? `${((body.costBasis / maxUsdcDeployed) * 100).toFixed(1)}%`
                : null
              const effectivePrice = livePrice ? liveTickPrice : body.currentPrice
              const unrealized = unrealizedAt(body.assetQty, body.costBasis, effectivePrice)
              const targetMode = formatTargetMode(body) ?? '—'
              const buyCount = body.buyOrders?.length
              const born = bodyBirth(body.createdAt)
              const ageText = born ? formatBodyAge(now - born) : '—'
              const tpText = !body.tpOrderId
                ? 'No sell order'
                : body.tpPrice > 0
                  ? `${formatPrice(body.tpPrice)}${body.tpPercent != null ? ` (${Number(body.tpPercent) >= 0 ? '+' : ''}${body.tpPercent}%)` : ''}`
                  : '—'
              const isHighlighted = highlightedBodyId === body.id
              const isFiltered = Boolean(body.tpOrderId) && selectedTpOrderId === body.tpOrderId
              const rowLabel = `${tierLabel}${body.mergeCount > 0 ? ` ×${body.mergeCount + 1}` : ''}`

              return (
                <tr key={body.id || from + index} className="border-t border-gray-700">
                  <th scope="row" className="pr-3 py-1 font-normal whitespace-nowrap">
                    <span>{emoji} {rowLabel}</span>
                    {capitalPct && <span className="text-cyan-400 ml-1">{capitalPct}</span>}
                  </th>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">
                    {body.assetQty != null ? formatAsset(body.assetQty) : '—'}
                  </td>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">
                    {body.costBasis != null ? formatMoney(body.costBasis) : '—'}
                  </td>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">
                    {body.avgPrice > 0 ? formatPrice(body.avgPrice) : '—'}
                  </td>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">
                    {unrealized == null
                      ? <span className="text-gray-400">—</span>
                      : <span className={pnlColorClass(unrealized)}>{formatMoney(unrealized, { signed: true })}</span>}
                  </td>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">{tpText}</td>
                  <td className="pr-3 py-1 whitespace-nowrap">{targetMode}</td>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">{buyCount != null ? buyCount : '—'}</td>
                  <td className="pr-3 py-1 whitespace-nowrap">{ageText}</td>
                  {showActions && (
                    <td className="pr-2 py-1 whitespace-nowrap">
                      <div className="inline-flex items-center gap-1">
                        {onHighlightBody && (
                          <Button
                            type="button"
                            variant={isHighlighted ? 'accent' : 'secondary'}
                            size="xs"
                            className={FOCUS_RING}
                            aria-pressed={isHighlighted}
                            aria-label={isHighlighted ? `Hide ${rowLabel} in 3D scene` : `Highlight ${rowLabel} in 3D scene`}
                            onClick={() => onHighlightBody(isHighlighted ? null : body.id)}
                          >
                            {isHighlighted ? 'Highlighted' : 'Highlight'}
                          </Button>
                        )}
                        {onBodySelect && body.tpOrderId && (
                          <Button
                            type="button"
                            variant={isFiltered ? 'primary' : 'secondary'}
                            size="xs"
                            className={FOCUS_RING}
                            aria-pressed={isFiltered}
                            aria-label={isFiltered ? `Clear Open Orders filter for ${rowLabel}` : `Filter Open Orders by ${rowLabel}`}
                            onClick={() => onBodySelect(body)}
                          >
                            {isFiltered ? 'Filtered' : 'Filter orders'}
                          </Button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <PaginationNav
        caption={caption}
        page={safePage}
        setPage={setPage}
        pageCount={pageCount}
        from={from}
        visibleLength={visible.length}
        total={bodies.length}
      />
    </div>
  )
}

function IncomingOrdersTable({ buyOrders, baseCurrency, quoteCurrency, pageSize, page, setPage }) {
  const { formatMoney, formatPrice, quoteLabel } = quoteFormatters(quoteCurrency)

  const pageCount = Math.max(1, Math.ceil(buyOrders.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  useEffect(() => {
    if (page !== safePage) setPage(safePage)
  }, [page, safePage, setPage])

  const from = safePage * pageSize
  const visible = buyOrders.slice(from, from + pageSize)
  const caption = `Incoming buy orders (${buyOrders.length})`

  return (
    <div className="mt-3">
      <div className="overflow-x-auto max-h-64 overflow-y-auto">
        <table className="w-full text-xs text-left text-gray-300">
          <caption className="text-left text-gray-400 mb-1">{caption}</caption>
          <thead className="text-gray-400">
            <tr>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Order</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Price</th>
              <th scope="col" className="pr-3 py-1 font-medium whitespace-nowrap">Quantity ({baseCurrency})</th>
              <th scope="col" className="py-1 font-medium whitespace-nowrap">Notional ({quoteLabel})</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((order, index) => {
              const price = Number(order.price)
              const size = Number(order.size)
              const notional = getOrderNotional(order)
              return (
                <tr key={order.orderId || from + index} className="border-t border-gray-700">
                  <th scope="row" className="pr-3 py-1 font-normal font-mono whitespace-nowrap">
                    {order.orderId || `Buy #${from + index + 1}`}
                  </th>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">
                    {Number.isFinite(price) && price > 0 ? formatPrice(price) : '—'}
                  </td>
                  <td className="pr-3 py-1 font-mono whitespace-nowrap">
                    {Number.isFinite(size) && size > 0 ? formatAsset(size) : '—'}
                  </td>
                  <td className="py-1 font-mono whitespace-nowrap">
                    {notional > 0 ? formatMoney(notional) : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <PaginationNav
        caption={caption}
        page={safePage}
        setPage={setPage}
        pageCount={pageCount}
        from={from}
        visibleLength={visible.length}
        total={buyOrders.length}
      />
    </div>
  )
}

/**
 * Accessible text summary and collapsible paginated native tables for 3D celestial scenes.
 * `summaryId` links to the canvas via `aria-describedby`. Neither the summary nor live
 * price cells use `aria-live` so live ticks do not flood assistive technology output.
 */
export default function CelestialDataTable({
  summaryId,
  summary = EMPTY,
  bodies = EMPTY,
  buyOrders = EMPTY,
  maxUsdcDeployed,
  baseCurrency = 'BTC',
  quoteCurrency,
  livePrice,
  highlightedBodyId = null,
  onHighlightBody,
  onBodySelect,
  selectedTpOrderId,
  pageSize = TABLE_PAGE_SIZE,
}) {
  const [open, setOpen] = useState(false)
  const [bodiesPage, setBodiesPage] = useState(0)
  const [ordersPage, setOrdersPage] = useState(0)

  const sortedBodies = useMemo(() => (open ? sortCelestialBodies(bodies) : EMPTY), [open, bodies])

  return (
    <div className="mt-2 text-xs text-gray-400 pointer-events-auto">
      {summary.length > 0 && (
        <div id={summaryId} data-celestial-summary className="sr-only">
          {summary.map((line, i) => <p key={i}>{line}</p>)}
        </div>
      )}
      <details className="mt-1" data-celestial-data onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary className={`cursor-pointer text-gray-300 hover:text-gray-100 ${FOCUS_RING} w-fit`}>
          View celestial data
        </summary>
        {open && (
          <>
            <BodiesTable
              bodies={sortedBodies}
              maxUsdcDeployed={maxUsdcDeployed}
              baseCurrency={baseCurrency}
              quoteCurrency={quoteCurrency}
              livePrice={livePrice}
              highlightedBodyId={highlightedBodyId}
              onHighlightBody={onHighlightBody}
              onBodySelect={onBodySelect}
              selectedTpOrderId={selectedTpOrderId}
              pageSize={pageSize}
              page={bodiesPage}
              setPage={setBodiesPage}
            />
            {buyOrders.length > 0 && (
              <IncomingOrdersTable
                buyOrders={buyOrders}
                baseCurrency={baseCurrency}
                quoteCurrency={quoteCurrency}
                pageSize={pageSize}
                page={ordersPage}
                setPage={setOrdersPage}
              />
            )}
          </>
        )}
      </details>
    </div>
  )
}
