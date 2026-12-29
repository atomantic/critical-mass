import { Link } from '../../lib/router'
import { formatExchangeName } from '../exchangeStyles'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'

export default function SetupReturnBanner({ returnContext, saved = false, className = '' }) {
  if (!returnContext) return null
  const { path, exchange, pair, mode } = returnContext
  const isAddFund = mode === 'add-fund'
  const exchangeLabel = formatExchangeName(exchange)
  const fundLabel = pair ? `${exchangeLabel} / ${pair}` : `new ${exchangeLabel} fund`
  const returnLinkLabel = isAddFund ? 'Return to fund setup' : `Return to ${pair} setup`

  return (
    <section
      aria-label="Fund setup return"
      className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-2.5 ${
        saved
          ? 'bg-green-950/40 border-green-700/70'
          : 'bg-gray-800/80 border-gray-700'
      } ${className}`}
    >
      <div className="flex items-center gap-2.5 text-sm text-gray-300 min-w-0">
        <span
          aria-hidden="true"
          className={`w-2 h-2 rounded-full shrink-0 ${saved ? 'bg-green-400' : 'bg-blue-400'}`}
        />
        <span className="truncate">
          {saved ? 'Saved — ready to finish ' : 'Setting up '}
          <strong className="font-medium text-white">{fundLabel}</strong>
        </span>
      </div>
      <Link
        to={path}
        className={`shrink-0 min-h-11 ${TOUCH_TARGET_RESET} inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
          saved
            ? 'bg-green-800 hover:bg-green-700 border-green-600 text-white'
            : 'bg-gray-700 hover:bg-gray-600 border-gray-600 text-gray-100'
        }`}
      >
        {returnLinkLabel}
      </Link>
    </section>
  )
}
