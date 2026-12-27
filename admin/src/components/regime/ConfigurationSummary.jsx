import Card from '../ui/Card'
import SafeLink from '../ui/SafeLink'
import { TOUCH_TARGET_RESET } from '../ui/touchTarget'
import React from 'react'
import { formatDuration, isUsdQuote, quoteFormatters } from '../../utils/format.mjs'
import { fieldValue } from '../../utils/regimeFieldValue.mjs'
import { AGGRESSIVENESS_LEVEL_META, detectAggressivenessLevel } from './aggressiveness'
import { ConfigTooltip } from './RegimeHelp'
import { CONFIG_TOOLTIPS } from './regimeTooltips'

function formatPresetLabel(config, presets) {
  const detected = detectAggressivenessLevel(config, presets)
  const raw = detected ?? config?.aggressiveness
  if (!raw) return null
  if (raw === 'custom') return 'Custom'
  return AGGRESSIVENESS_LEVEL_META[raw]?.label ?? raw
}

function formatCompactInterval(ms) {
  const whole = ms % 3_600_000 === 0 || (ms < 3_600_000 && ms % 60_000 === 0)
  return formatDuration(ms, whole ? 'interval' : 'roundedMinutes')
}

function ConfigurationSummary({ config, entryMode, quoteCurrency = 'USD', exchange, pair, presets }) {
  if (!config) return null
  const presetLabel = formatPresetLabel(config, presets)
  const configHref = exchange && pair ? `/${exchange}/${encodeURIComponent(pair)}/config` : null
  const riskConfigHref = configHref ? `${configHref}?tab=risk` : null
  const { formatMoney } = quoteFormatters(quoteCurrency)
  const formatCap = value => formatMoney(value, { decimals: Number.isInteger(value) ? 0 : 2 })

  const minBuyEnabled = Boolean(fieldValue(config, 'minBuyEnabled'))
  const minBuyUsdc = Number(fieldValue(config, 'minBuyUsdc'))
  const minBuyIntervalMs = Number(fieldValue(config, 'minBuyIntervalMs'))
  const effectiveEntryMode = entryMode ?? fieldValue(config, 'entryMode')
  const minBuyPaused = minBuyEnabled && effectiveEntryMode === 'ladder'
  const dailyBuyLimitUsdc = Number(fieldValue(config, 'dailyBuyLimitUsdc'))

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-medium text-gray-400">Configuration Summary</h2>
          {config.dryRun && (
            <span className="px-2 py-0.5 bg-purple-900/50 text-purple-400 text-xs rounded-sm">
              Dry-Run Enabled
            </span>
          )}
        </div>
        {configHref && (
          <div className="flex flex-wrap items-center gap-3">
            <SafeLink
              to={riskConfigHref}
              className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-xs font-medium text-blue-400 hover:text-blue-300 transition-colors`}
            >
              Risk settings
            </SafeLink>
            <SafeLink
              to={configHref}
              className={`min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center text-xs font-medium text-blue-400 hover:text-blue-300 transition-colors`}
            >
              Edit configuration
            </SafeLink>
          </div>
        )}
      </div>

      {presetLabel && (
        <div className="flex flex-wrap items-center gap-2 mb-3 text-xs text-gray-400">
          <span>
            Preset: <span className="text-white font-medium">{presetLabel}</span>
          </span>
          {config.aggressivenessAutoFollow === true && (
            <span className="px-1.5 py-0.5 bg-blue-900/40 text-blue-300 rounded-sm text-2xs">
              Auto-follow
            </span>
          )}
        </div>
      )}

      <div className="grid grid-cols-3 gap-4 text-xs">
        <div>
          <span className="text-gray-400">Base Size<ConfigTooltip topic="Base Size" tip={CONFIG_TOOLTIPS.baseSize} align="left" /></span>
          <div className="flex items-center gap-1">
            <span className="text-white">
              {Number.isFinite(config.baseSizeUsdc)
                ? (isUsdQuote(quoteCurrency) ? `$${config.baseSizeUsdc}` : `${config.baseSizeUsdc} ${quoteCurrency}`)
                : '—'}
            </span>
            {config.sizeAutoManaged && (
              <span className="px-1 py-0.5 bg-purple-900/50 text-purple-400 text-xs rounded-sm">Auto</span>
            )}
          </div>
        </div>
        <div>
          <span className="text-gray-400">k Factor<ConfigTooltip topic="k Factor" tip={CONFIG_TOOLTIPS.kFactor} /></span>
          <div className="text-white">{config.kFactor}</div>
        </div>
        <div>
          <span className="text-gray-400">Entry Offset<ConfigTooltip topic="Entry Offset" tip={CONFIG_TOOLTIPS.entryOffset} align="right" /></span>
          <div className="text-white">{config.entryOffsetBps}bps</div>
        </div>
        <div>
          <span className="text-gray-400">Min Interval<ConfigTooltip topic="Min Interval" tip={CONFIG_TOOLTIPS.minInterval} align="left" /></span>
          <div className="text-white">{Number.isFinite(config.minIntervalMs) ? `${config.minIntervalMs / 1000}s` : '—'}</div>
        </div>
        <div>
          <span className="text-gray-400">Max Interval<ConfigTooltip topic="Max Interval" tip={CONFIG_TOOLTIPS.maxInterval} /></span>
          <div className="text-white">{Number.isFinite(config.maxIntervalMs) ? `${config.maxIntervalMs / 60000}m` : '—'}</div>
        </div>
        <div>
          <span className="text-gray-400">TP Range<ConfigTooltip topic="TP Range" tip={CONFIG_TOOLTIPS.tpRange} align="right" /></span>
          <div className="flex items-center gap-1">
            <span className="text-white">
              {Number.isFinite(config.tpMinPercent) && Number.isFinite(config.tpMaxPercent)
                ? `${config.tpMinPercent.toFixed(4)}% - ${config.tpMaxPercent.toFixed(4)}%`
                : '—'}
            </span>
            {config.tpAutoManaged && (
              <span className="px-1 py-0.5 bg-cyan-900/50 text-cyan-400 text-xs rounded-sm">Auto</span>
            )}
          </div>
        </div>
        <div>
          <span className="text-gray-400">Caution Scale<ConfigTooltip topic="Caution Scale" tip={CONFIG_TOOLTIPS.cautionScale} align="left" /></span>
          <div className="text-white">{config.cautionScale}</div>
        </div>
        <div>
          <span className="text-gray-400">Trend Scale<ConfigTooltip topic="Trend Scale" tip={CONFIG_TOOLTIPS.trendScale} /></span>
          <div className="text-white">{config.trendScale}</div>
        </div>
        <div>
          <span className="text-gray-400">Max Cycle Buys<ConfigTooltip topic="Max Cycle Buys" tip={CONFIG_TOOLTIPS.maxCycleBuys} align="right" /></span>
          <div className="text-white">{config.maxCycleBuys}</div>
        </div>
        <div>
          <span className="text-gray-400">Minimum Buy<ConfigTooltip topic="Minimum Buy" tip={CONFIG_TOOLTIPS.minimumBuy} align="left" /></span>
          <div className="flex flex-wrap items-center gap-1">
            {minBuyEnabled && Number.isFinite(minBuyUsdc) && minBuyUsdc > 0 && Number.isFinite(minBuyIntervalMs) && minBuyIntervalMs > 0 ? (
              <>
                <span className="text-white">{formatCap(minBuyUsdc)} / {formatCompactInterval(minBuyIntervalMs)}</span>
                {minBuyPaused && (
                  <span className="px-1 py-0.5 bg-amber-900/50 text-amber-300 text-xs rounded-sm">Paused</span>
                )}
              </>
            ) : (
              <span className="text-gray-400">Off</span>
            )}
          </div>
        </div>
        <div>
          <span className="text-gray-400">Daily Buy Limit<ConfigTooltip topic="Daily Buy Limit" tip={CONFIG_TOOLTIPS.dailyBuyLimit} /></span>
          <div>
            {Number.isFinite(dailyBuyLimitUsdc) && dailyBuyLimitUsdc > 0 ? (
              <span className="text-white">{formatCap(dailyBuyLimitUsdc)}</span>
            ) : (
              <span className="text-gray-400">Off</span>
            )}
          </div>
        </div>
      </div>
    </Card>
  )
}

export default React.memo(ConfigurationSummary)
