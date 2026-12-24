import React from 'react'
import OptimizerStatusCard from './OptimizerStatusCard'
import { plural } from '../../utils/plural.mjs'

function TpOptimizerPanel({ tpOptimizer }) {
  const sampleSummary = `${plural(tpOptimizer.sampleCount || 0, 'cycle')} + ${tpOptimizer.volSampleCount || 0} vol`
  const evalAge = tpOptimizer.lastVolEvaluationTime
    ? `${Math.round((Date.now() - Math.max(tpOptimizer.lastEvaluationTime || 0, tpOptimizer.lastVolEvaluationTime || 0)) / 60000)}m ago`
    : `${plural(tpOptimizer.cyclesSinceEval || 0, 'cycle')} ago`

  return (
    <OptimizerStatusCard
      enabled={tpOptimizer.enabled}
      title="TP Auto-Management"
      accent="cyan"
      settingsTitle="Current TP Settings"
      settingsItems={[
        { label: 'Min', value: <>{tpOptimizer.currentConfig?.tpMinPercent?.toFixed(2)}%</> },
        { label: 'Max', value: <>{tpOptimizer.currentConfig?.tpMaxPercent?.toFixed(2)}%</> },
        { label: 'Holdback', value: tpOptimizer.currentConfig?.holdbackRatio?.toFixed(2) },
      ]}
      showStats={(tpOptimizer.totalCombinedSamples || tpOptimizer.sampleCount || 0) >= 3}
      statsTitle={`Observed Percentiles (${sampleSummary})`}
      statsItems={[
        { label: 'p25', value: <>{tpOptimizer.percentiles?.p25?.toFixed(2)}%</> },
        { label: 'p50', value: <>{tpOptimizer.percentiles?.p50?.toFixed(2)}%</> },
        { label: 'p75', value: <>{tpOptimizer.percentiles?.p75?.toFixed(2)}%</> },
      ]}
      evalLeft={`Last eval: ${evalAge}`}
      evalRight={sampleSummary}
      adjustmentHistory={tpOptimizer.adjustmentHistory}
      formatAdjustment={(adj) => <>{adj.tpMin?.toFixed(1)}%-{adj.tpMax?.toFixed(1)}%</>}
    />
  )
}

export default React.memo(TpOptimizerPanel)
