import { FormFieldset, FormInput } from '../ui/FormControls'
import { SectionCard } from '../ui/SectionCard'
import StatusBadge from '../ui/StatusBadge'
import DisclosureCard from '../ui/DisclosureCard'
import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { minimumBuyCostNote } from '../../utils/minimumBuyCopy.mjs'
import RegimeField from './RegimeField'
import { REGIME_FIELDS } from '../../../../shared/regime-fields.mjs'
import { TIERS as CELESTIAL_TIERS, formatTierCapitalRange } from '../../../../shared/celestial-tiers.mjs'

// Each card places its groups alongside its own conditions and explanatory copy.
// Ungrouped fields render in declaration order in the card's main input grid.
function fieldsFor(card, { regimeConfig, handleRegimeChange, baseCurrency, quoteCurrency, fieldErrors }) {
  return (group) => REGIME_FIELDS.filter(field => field.editable && field.card === card && field.group === group)
    .map(field => <RegimeField key={field.key} field={field} value={fieldValue(regimeConfig, field.key)}
      onChange={value => handleRegimeChange(field.key, value)} baseCurrency={baseCurrency} quoteCurrency={quoteCurrency}
      error={fieldErrors?.[field.key]} />)
}

export function VolatilityClockCard(props) {
  const { config, handleChange, regimeConfig, quoteCurrency, productIdLocked = false, dirty = false } = props
  const fields = fieldsFor('volatilityClock', props)
  const minBuyEnabled = Boolean(fieldValue(regimeConfig, 'minBuyEnabled'))
  const isLadderMode = fieldValue(regimeConfig, 'entryMode') === 'ladder'
  const cost = minBuyEnabled ? minimumBuyCostNote(regimeConfig, quoteCurrency) : null
  return (
    <SectionCard as="h3" title="Volatility Clock" dirty={dirty}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FormInput label="Product ID" hint={productIdLocked ? 'Fixed for an existing fund; create a new fund to trade another pair.' : 'Trading pair (e.g. BTC-USDC).'} value={config.productId} onChange={(v) => handleChange('productId', v)} readOnly={productIdLocked} />
        {fields()}
      </div>
      <div className="mt-3 border-t border-gray-700 pt-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            {fields('minimumBuy')}
          </div>
          {isLadderMode && (
            <StatusBadge tone="warning" appearance="soft" size="pill" className="mt-2 shrink-0">
              Paused in Ladder mode
            </StatusBadge>
          )}
        </div>
        {isLadderMode && (
          <div className="mt-2 rounded-sm border border-amber-700/50 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
            Minimum Buy is paused while Entry Mode is set to Ladder.
          </div>
        )}
        {minBuyEnabled && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
              {fields('minimumBuyTuning')}
            </div>
            {cost?.text && <div className="mt-2 text-xs text-gray-400">{cost.text}</div>}
            {cost?.warning && (
              <div className="mt-1 text-xs text-amber-300">
                <span>{cost.warning}</span>{' '}
                <span className="text-amber-200">(Risk Caps · Risk &amp; Safety)</span>
              </div>
            )}
          </>
        )}
      </div>
    </SectionCard>
  )
}

export function RegimeScalingCard(props) {
  const { regimeConfig, dirty = false } = props
  const fields = fieldsFor('regimeScaling', props)
  const fv = (key) => fieldValue(regimeConfig, key)
  return (
    <SectionCard as="h3" title="Regime Scaling" dirty={dirty}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {fields()}
      </div>
      <div className="mt-2 text-xs text-gray-400">
        Scaling: HARVEST={fv('harvestScale')}x, CAUTION={fv('cautionScale')}x, TREND={fv('trendScale')}x base size
      </div>
    </SectionCard>
  )
}

export function EntryModeLadderCard(props) {
  const { regimeConfig, quoteCurrency, dirty = false } = props
  const fields = fieldsFor('entryModeLadder', props)
  const fv = (key) => fieldValue(regimeConfig, key)
  return (
    <SectionCard as="h3" title="Entry Mode & Ladder" className="lg:col-span-2" dirty={dirty}>
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3 mb-3">
        {fields()}
        <div className="sm:pt-5">
          {fields('autoSwitch')}
        </div>
        {regimeConfig.ladderAutoSwitch && fields('volatility')}
      </div>
      {(regimeConfig.entryMode === 'ladder' || regimeConfig.ladderAutoSwitch) && (
        <>
          <div className="bg-indigo-900/20 border border-indigo-700/30 rounded-sm p-3 mb-3">
            <div className="text-xs text-indigo-300">
              Ladder mode uses the remaining budget, capped by Max Deployed and available {quoteCurrency}, to place limit buy orders from just below the current price
              down to an ATH-based floor using the configured Size Mode. Ladder orders stay in place during flash events.
              The ladder rebuilds automatically after a cycle reset, and you can rebuild it manually with <span className="font-medium">Rebuild Ladder</span>.
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
            {fields('ladder')}
          </div>
          <div className="mt-2 text-xs text-gray-400">
            Dynamic order count. Floor at {fv('ladderMaxAthDropPct')}% below ATH. {fv('ladderSizeMode')} sizing across the ladder.
            {regimeConfig.ladderAutoSwitch && ` Auto-switches to ladder when vol expands ${fv('ladderAutoSwitchVolMult')}x.`}
          </div>
        </>
      )}
    </SectionCard>
  )
}

export function TakeProfitCard(props) {
  const { regimeConfig, baseCurrency, dirty = false } = props
  const fields = fieldsFor('takeProfit', props)
  const fv = (key) => fieldValue(regimeConfig, key)
  return (
    <SectionCard as="h3" title="Take-Profit" dirty={dirty}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {fields()}
      </div>
      <div className="mt-2 text-xs text-gray-400">
        Base allocation: <span className="text-white font-medium">{((fv('holdbackRatio')) * 100).toFixed(0)}%</span> of gross TP profit to retained {baseCurrency}, valued at the target price.
        {' '}The body tier multiplies this ratio; the effective profit share is capped at 95%.
        <details className="mt-1.5">
          <summary className="cursor-pointer select-none text-blue-400 hover:text-blue-300 font-medium focus-visible:outline-2 focus-visible:outline-blue-500 rounded-sm">
            Show holdback example
          </summary>
          <p className="mt-1.5 leading-relaxed text-gray-400">
            Example: 0.01 BTC at $100,000/BTC targeting $110,000/BTC, with ratio 0.5 and tier scale 1, has $100 gross profit. Allocating $50 to retained BTC leaves about 0.00045455 BTC (4.55% of the position), with about 0.00954545 BTC to sell.
            {' '}This example excludes fees and rounds quantities to eight decimals. Actual placement also applies quantity rounding, a minimum holdback, fee floors and exchange minimums; net returns are not guaranteed.
          </p>
        </details>
      </div>
      <div className="mt-3 border-t border-gray-700 pt-3">
        {fields('recovery')}
        {fv('recoveryTargetsEnabled') === true && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {fields('recoveryTuning')}
          </div>
        )}
      </div>
    </SectionCard>
  )
}

export function RegimeDetectionCard(props) {
  const { disclosure } = props
  const fields = fieldsFor('regimeDetection', props)
  return (
    <DisclosureCard cardId="regimeDetection" title="Regime Detection" disclosure={disclosure}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {fields()}
      </div>
    </DisclosureCard>
  )
}

export function CelestialHierarchyCard(props) {
  const { regimeConfig, baseCurrency, dirty = false } = props
  const fields = fieldsFor('celestialHierarchy', props)
  const fv = (key) => fieldValue(regimeConfig, key)
  return (
    <SectionCard as="h3" title="Celestial Hierarchy" className="lg:col-span-2" dirty={dirty}>
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
        {fields()}
      </div>
      <div className="mt-2 text-xs text-gray-400">
        Each buy creates a celestial body. Bodies merge when TP prices are close, and promote to higher tiers as mass grows.
        Tiers: {CELESTIAL_TIERS.map(t => `${t.emoji} ${t.label.toLowerCase()}`).join(' → ')}.
        Higher tiers have wider TP targets and hold more {baseCurrency}.
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer select-none text-xs text-blue-400 hover:text-blue-300 font-medium focus-visible:outline-2 focus-visible:outline-blue-500 rounded-sm">
          Show celestial tiers ({CELESTIAL_TIERS.length})
        </summary>
        <div className="mt-2 grid grid-cols-3 sm:grid-cols-4 md:grid-cols-9 gap-1 text-xs text-center">
          {CELESTIAL_TIERS.map(tier => (
            <div key={tier.name} className="bg-gray-800/50 rounded-sm p-1">
              <div>{tier.emoji}</div>
              <div className="text-gray-400">{tier.label}</div>
              <div className="text-gray-400">{formatTierCapitalRange(tier, fv('maxUsdcDeployed'))}</div>
            </div>
          ))}
        </div>
      </details>
    </SectionCard>
  )
}

export function MacroRegimeCard(props) {
  const { regimeConfig, disclosure } = props
  const fields = fieldsFor('macro', props)
  return (
    <DisclosureCard cardId="macro" title="Macro Regime (Multi-Timeframe)" disclosure={disclosure} className="lg:col-span-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3">
        {fields('switch')}
        {regimeConfig.macroEnabled && (
          <span className="text-xs text-cyan-400">
            Hourly + daily EMA overlay modulates sizing, TP, and entry offset
          </span>
        )}
      </div>
      {regimeConfig.macroEnabled && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 mb-4">
            {fields()}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <FormFieldset
              variant="card"
              legend="Accumulation (buying dips harder)"
              className="bg-green-900/15 border-green-800/30"
              legendClassName="text-green-400"
            >
              <div className="grid grid-cols-3 gap-2">
                {fields('accumulation')}
              </div>
            </FormFieldset>
            <FormFieldset
              variant="card"
              legend="Markup (uptrend — reduce exposure)"
              className="bg-yellow-900/15 border-yellow-800/30"
              legendClassName="text-yellow-400"
            >
              <div className="grid grid-cols-3 gap-2">
                {fields('markup')}
              </div>
            </FormFieldset>
            <FormFieldset
              variant="card"
              legend="Decline (capitulation — conservative)"
              className="bg-red-900/15 border-red-800/30"
              legendClassName="text-red-400"
            >
              <div className="grid grid-cols-3 gap-2">
                {fields('decline')}
              </div>
            </FormFieldset>
          </div>
          <div className="mt-2 text-xs text-gray-400">
            RANGING mode uses 1.0x for all multipliers (passthrough). Score range: -100 to +100. Thresholds must be ordered: decline &lt; accumulation &lt; markup.
          </div>
          <div className="mt-4 border-t border-gray-700 pt-3">
            <h4 className="mb-2 text-sm font-medium text-gray-300">Long-Term Bias &amp; Cash Pacing</h4>
            {regimeConfig.longTermBiasEnabled === false && (
              <p className="mb-2 text-xs text-yellow-400">
                Long-Term Bias is off, so the other settings in this group have no effect.
              </p>
            )}
            <div className="mb-3 grid gap-3 sm:grid-cols-2">
              {fields('bias')}
            </div>
          </div>
        </>
      )}
    </DisclosureCard>
  )
}

export function TpAutoManagementCard(props) {
  const { regimeConfig, dirty = false } = props
  const fields = fieldsFor('tpAutoManagement', props)
  const fv = (key) => fieldValue(regimeConfig, key)
  return (
    <SectionCard as="h3" title="TP Auto-Management" className="lg:col-span-2" dirty={dirty}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-3">
        {fields('switch')}
        {regimeConfig.tpAutoManaged && (
          <span className="text-xs text-cyan-400">
            Adjusts TP using completed cycles and streaming volatility samples
          </span>
        )}
      </div>
      {regimeConfig.tpAutoManaged && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            {fields()}
          </div>
          <div className="mt-2 text-xs text-gray-400">
            After at least {fv('tpMinSampleSize')} completed cycles, evaluates the TP range every {fv('tpEvaluationCycles')} cycles
            or on the next completed cycle after {fv('tpEvaluationMaxHours')} hours.
            Streaming volatility can also trigger adjustments every 30 minutes once 10 combined cycle and volatility samples accumulate.
            The Holdback Ratio stays at the value configured in the Take-Profit card.
          </div>
        </>
      )}
    </SectionCard>
  )
}

export function SizeAutoManagementCard(props) {
  const { regimeConfig, dirty = false } = props
  const fields = fieldsFor('sizeAutoManagement', props)
  const fv = (key) => fieldValue(regimeConfig, key)
  const enabled = Boolean(fv('sizeAutoManaged'))
  const autoCycleBuys = Boolean(fv('sizeAutoCycleBuys'))

  return (
    <SectionCard as="h3" title="Size Auto-Management" className="lg:col-span-2" dirty={dirty}>
      {fields('switch')}
      {enabled && (
        <>
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            {fields()}
          </div>
          <div className="mt-3">
            {fields('cycleSwitch')}
            {autoCycleBuys && (
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
                {fields('cycleLimits')}
              </div>
            )}
          </div>
        </>
      )}
    </SectionCard>
  )
}

export function RiskCapsCard(props) {
  const { dirty = false } = props
  const fields = fieldsFor('riskCaps', props)
  return (
    <SectionCard as="h3" title="Risk Caps" dirty={dirty}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {fields()}
      </div>
      <div className="mt-2 text-xs text-gray-400">
        Auto-reset hours: 0 = disabled. After this time at a limit, the engine resumes with reset counters.
      </div>
    </SectionCard>
  )
}

export function OrderExecutionCard(props) {
  const { disclosure } = props
  const fields = fieldsFor('orderExecution', props)
  return (
    <DisclosureCard cardId="orderExecution" title="Order Execution" disclosure={disclosure}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {fields()}
      </div>
    </DisclosureCard>
  )
}

export function SafetyTailEventsCard(props) {
  const { regimeConfig, disclosure } = props
  const fields = fieldsFor('safetyTail', props)
  return (
    <DisclosureCard cardId="safetyTail" title="Safety & Tail Events" disclosure={disclosure}>
      {regimeConfig.entryMode === 'ladder' ? (
        <div className="text-xs text-gray-400 italic">
          These settings apply to Reactive mode only. Ladder mode bypasses tail event checks — the ladder IS the flash event strategy.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {fields()}
          </div>
          <div className="mt-3">
            {fields('flashSwitch')}
          </div>
        </>
      )}
    </DisclosureCard>
  )
}

export function SystemHealthCard(props) {
  const { disclosure } = props
  const fields = fieldsFor('systemHealth', props)
  return (
    <DisclosureCard cardId="systemHealth" title="System Health" disclosure={disclosure}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {fields()}
      </div>
      <div className="mt-2 text-xs text-gray-400">
        System enters SAFE mode when health thresholds are exceeded. Safe Recovery is time healthy before exiting SAFE.
      </div>
    </DisclosureCard>
  )
}
