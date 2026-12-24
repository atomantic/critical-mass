import InfoTooltip from '../ui/InfoTooltip'

// Info icon + help popup for config labels
export function ConfigTooltip({ topic, tip, align = 'center', width = 'w-52' }) {
  const accessibleTopic = typeof topic === 'string' ? topic.trim() : ''
  if (!accessibleTopic) {
    throw new Error('ConfigTooltip requires a non-empty topic prop')
  }
  return <InfoTooltip tip={tip} align={align} width={width} label={`Help for ${accessibleTopic}`} />
}
