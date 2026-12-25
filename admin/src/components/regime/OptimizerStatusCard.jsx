import Card from '../ui/Card'
import { DARK_TEXT_TOKENS } from '../ui/contrastTokens.mjs'
import { formatDateTime } from '../../utils/format.mjs'

const ACCENT_STYLES = {
  purple: {
    box: 'bg-purple-900/20 border border-purple-700/30',
    title: DARK_TEXT_TOKENS.purpleAccent,
    value: 'text-purple-400',
  },
  cyan: {
    box: 'bg-cyan-900/20 border border-cyan-700/30',
    title: DARK_TEXT_TOKENS.cyanAccent,
    value: 'text-cyan-400',
  },
}

function OptimizerStatusCard({
  enabled,
  title,
  accent,
  settingsTitle,
  settingsItems,
  showStats,
  statsTitle,
  statsItems,
  evalLeft,
  evalRight,
  adjustmentHistory,
  formatAdjustment,
}) {
  if (!enabled) return null

  const styles = ACCENT_STYLES[accent] || ACCENT_STYLES.cyan

  return (
    <Card padding="p-3">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-xs font-medium text-gray-400">{title}</h3>
        <span className="px-1.5 py-0.5 bg-green-900/50 text-green-400 text-2xs rounded-sm">
          Active
        </span>
      </div>

      <div className="space-y-2 text-xs">
        <div className="p-2 bg-gray-900/50 rounded-sm">
          <div className="text-gray-400 text-2xs mb-1">{settingsTitle}</div>
          <div className="grid grid-cols-3 gap-2">
            {settingsItems.map((item) => (
              <div key={item.label}>
                <span className="text-gray-400">{item.label}:</span>{' '}
                <span className="text-white font-mono">{item.value}</span>
              </div>
            ))}
          </div>
        </div>

        {showStats && (
          <div className={`p-2 ${styles.box} rounded-sm`}>
            <div className={`${styles.title} text-2xs mb-1`}>{statsTitle}</div>
            <div className="grid grid-cols-3 gap-2">
              {statsItems.map((item) => (
                <div key={item.label}>
                  <span className="text-gray-400">{item.label}:</span>{' '}
                  <span className={`${item.valueClassName || styles.value} font-mono`}>{item.value}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex justify-between text-gray-400 text-2xs">
          <span>{evalLeft}</span>
          <span>{evalRight}</span>
        </div>

        {adjustmentHistory?.length > 0 && (
          <div className="pt-2 border-t border-gray-700">
            <div className="text-gray-400 text-2xs mb-1">Recent Adjustments</div>
            <div className="space-y-0.5 max-h-16 overflow-y-auto">
              {adjustmentHistory.slice(-3).reverse().map((adj, idx) => (
                <div key={idx} className="text-2xs text-gray-400 flex justify-between">
                  <span>{formatDateTime(adj.timestamp, 'localStamp')}</span>
                  <span className={styles.value}>{formatAdjustment(adj)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  )
}

export default OptimizerStatusCard
