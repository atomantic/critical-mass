import { CHART_PATTERN_KEYS } from './chartPatternIds'

/**
 * Shared SVG `<defs><pattern>` definitions for color-independent chart encoding (WCAG 2.2 SC 1.4.1 / G111).
 * All strokes and marks are >= 1.5px so patterns remain legible at 1x DPI, under zoom, and in grayscale.
 */
export function ChartPatterns({ ids, names = CHART_PATTERN_KEYS }) {
  const include = new Set(names)
  return (
    <defs>
      {include.has('sellVolume') && (
        <pattern
          id={ids.sellVolume}
          width={6}
          height={6}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width={6} height={6} fill="#ef4444" />
          <line x1={0} y1={0} x2={0} y2={6} stroke="#1f2937" strokeWidth={2} />
        </pattern>
      )}
      {include.has('bearishCloud') && (
        <pattern
          id={ids.bearishCloud}
          width={8}
          height={8}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(-45)"
        >
          <rect width={8} height={8} fill="rgba(255, 0, 0, 0.22)" />
          <line x1={0} y1={0} x2={0} y2={8} stroke="rgba(239, 68, 68, 0.7)" strokeWidth={1.5} />
        </pattern>
      )}
      {include.has('bearishCloudInner') && (
        <pattern
          id={ids.bearishCloudInner}
          width={8}
          height={8}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(-45)"
        >
          <rect width={8} height={8} fill="rgba(128, 0, 0, 0.18)" />
          <line x1={0} y1={0} x2={0} y2={8} stroke="rgba(185, 28, 28, 0.65)" strokeWidth={1.5} />
        </pattern>
      )}
      {include.has('regimeHarvest') && (
        <pattern
          id={ids.regimeHarvest}
          width={8}
          height={8}
          patternUnits="userSpaceOnUse"
        >
          <rect width={8} height={8} fill="rgba(34, 197, 94, 0.25)" />
          <circle cx={4} cy={4} r={1.5} fill="#22c55e" fillOpacity={0.85} />
        </pattern>
      )}
      {include.has('regimeCaution') && (
        <pattern
          id={ids.regimeCaution}
          width={8}
          height={8}
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width={8} height={8} fill="rgba(234, 179, 8, 0.22)" />
          <line x1={0} y1={0} x2={0} y2={8} stroke="#eab308" strokeWidth={1.75} strokeOpacity={0.85} />
        </pattern>
      )}
      {include.has('regimeTrend') && (
        <pattern
          id={ids.regimeTrend}
          width={8}
          height={8}
          patternUnits="userSpaceOnUse"
        >
          <rect width={8} height={8} fill="rgba(239, 68, 68, 0.25)" />
          <path d="M 0,0 L 8,8 M 8,0 L 0,8" stroke="#ef4444" strokeWidth={1.5} strokeOpacity={0.85} />
        </pattern>
      )}
    </defs>
  )
}
