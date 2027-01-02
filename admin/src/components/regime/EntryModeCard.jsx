import { entryModeLabel } from '../../../../shared/regime-fields.mjs'
import { quoteFormatters } from '../../utils/format.mjs'
import { plural } from '../../utils/plural.mjs'
import StatusBadge from '../ui/StatusBadge'
import { ConfigTooltip } from './RegimeHelp'
import { REGIME_TOOLTIPS } from './regimeTooltips'

export default function EntryModeCard({ entryMode, ladder, autoSwitch, ladderAutoSwitch, quoteCurrency = 'USD' }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const isLadder = entryMode === 'ladder'
  return (
    <>
      <div className={`col-span-1 ${isLadder ? 'bg-indigo-900/30 border-indigo-700/50' : 'bg-gray-800 border-gray-700'} border rounded-sm p-1.5`}>
        <div className="flex items-center justify-between">
          <span className="text-2xs text-gray-400">
            Entry<ConfigTooltip topic="Entry Mode" tip={REGIME_TOOLTIPS.entryMode} align="right" width="w-72" />
          </span>
          {ladderAutoSwitch && (
            <StatusBadge tone="dryRun" appearance="soft" size="compact">Auto</StatusBadge>
          )}
        </div>
        <div className={`text-xl font-bold ${isLadder ? 'text-indigo-400' : 'text-gray-200'}`}>
          {entryModeLabel(entryMode)}
        </div>
        <div className="text-2xs text-gray-400">
          {ladder?.active
            ? `${plural(ladder.pendingOrders, "order")} (${formatMoney(ladder.committedUsdc ?? 0)})`
            : isLadder ? 'No ladder resting' : 'One order per trigger'}
        </div>
        {autoSwitch && (
          <div className="text-2xs text-gray-400 mt-0.5">
            Vol: <span className={autoSwitch.volExpansion >= autoSwitch.threshold ? 'text-purple-400' : 'text-gray-400'}>{autoSwitch.volExpansion}x</span>
            <span className="text-gray-400"> / {autoSwitch.threshold}x</span>
          </div>
        )}
      </div>
    </>
  )
}
