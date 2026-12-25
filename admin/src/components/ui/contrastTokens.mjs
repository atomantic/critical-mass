// Contrast-verified Tailwind v4 tokens for dark admin surfaces (bg-gray-800 /
// bg-gray-900 and tinted alert/metric cards). Text tokens meet >= 4.5:1
// (WCAG 2.2 SC 1.4.3 / G18); control boundary tokens meet >= 3.0:1
// (WCAG 2.2 SC 1.4.11 / G209).
export const DARK_TEXT_TOKENS = {
  cyanAccent: 'text-cyan-300',
  greenAccent: 'text-green-300',
  amberAccent: 'text-amber-300',
  yellowNote: 'text-yellow-300',
  purpleAccent: 'text-purple-300',
  redDetail: 'text-red-300',
}

export const DARK_BOUNDARY_TOKENS = {
  inactiveControl: 'border-gray-400',
  inactiveControlHover: 'hover:border-gray-300',
}

export const DARK_SURFACE_TOKENS = {
  mutedAlertSurface: 'bg-gray-900/60 border-gray-700 text-gray-300',
  mutedRowSurface: 'bg-gray-900/40',
}
