import { memo } from 'react'
import OptimizerStatusCard from './OptimizerStatusCard'
import { isUsdQuote, quoteFormatters } from '../../utils/format.mjs'
import { plural } from '../../utils/plural.mjs'

function SizeOptimizerPanel({ sizeOptimizer, quoteCurrency }) {
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const baseSize = sizeOptimizer.currentConfig?.baseSizeUsdc

  return (
    <OptimizerStatusCard
      enabled={sizeOptimizer.enabled}
      title="Size Auto-Management"
      accent="purple"
      settingsTitle="Current Size Settings"
      settingsItems={[
        { label: 'Base', value: isUsdQuote(quoteCurrency) ? `$${baseSize}` : `${baseSize} ${quoteCurrency}` },
        { label: 'Cap', value: formatMoney(sizeOptimizer.currentConfig?.maxUsdcDeployed) },
        { label: 'Max Buys', value: sizeOptimizer.currentConfig?.maxCycleBuys },
      ]}
      showStats={sizeOptimizer.totalCycleCount >= 3}
      statsTitle={`Step Usage (${plural(sizeOptimizer.totalCycleCount, 'cycle')})`}
      statsItems={[
        { label: 'Avg', value: sizeOptimizer.stats?.avgStepsUsed?.toFixed(1) },
        { label: 'P90', value: sizeOptimizer.stats?.p90StepsUsed },
        { label: 'Fund equity', value: sizeOptimizer.lastKnownBalance > 0 ? formatMoney(sizeOptimizer.lastKnownBalance) : '—', valueClassName: 'text-white' },
      ]}
      evalLeft={`Cycles since eval: ${sizeOptimizer.cyclesSinceEval || 0}`}
      evalRight={`Samples: ${sizeOptimizer.recentCycleCount || 0}`}
      adjustmentHistory={sizeOptimizer.adjustmentHistory}
      formatAdjustment={(adj) => adj.reason}
    />
  )
}

export default memo(SizeOptimizerPanel)
