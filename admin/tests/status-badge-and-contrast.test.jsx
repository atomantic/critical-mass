import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { ESLint } from 'eslint'
import StatusBadge from '../src/components/ui/StatusBadge'
import ToggleSwitch from '../src/components/ui/ToggleSwitch'
import { STATUS_BADGE_TONES, getEngineStatusBadge } from '../src/components/ui/statusBadgeTones.mjs'
import { DARK_BOUNDARY_TOKENS, DARK_SURFACE_TOKENS, DARK_TEXT_TOKENS } from '../src/components/ui/contrastTokens.mjs'
import { pnlColorClass } from '../src/utils/pnlFormat.mjs'
import { TIERS, TIER_COLORS, TIER_TEXT_COLORS } from '../../shared/celestial-tiers.mjs'

afterEach(() => cleanup())

const REQUIRED_TONES = [
  'running',
  'dryRun',
  'draining',
  'unreachable',
  'closed',
  'stopped',
  'opportunity',
  'dislocation',
  'muted',
  'info',
  'indigo',
  'warning',
  'cyan',
  'harvest',
  'caution',
  'trend',
  'healthy',
  'degraded',
  'stale',
]

// Exact sRGB WCAG 2.2 relative luminance and contrast helpers.
function hexToSrgb(hex) {
  const clean = hex.replace('#', '')
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ]
}

function oklchToSrgb(L, C, Hdeg) {
  const H = (Hdeg * Math.PI) / 180
  const a = C * Math.cos(H)
  const b = C * Math.sin(H)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b
  const l = l_ ** 3
  const m = m_ ** 3
  const s = s_ ** 3
  const rLin = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
  const gLin = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
  const bLin = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  const toSrgb = (c) => {
    const cl = Math.max(0, Math.min(1, c))
    return cl <= 0.0031308 ? 12.92 * cl : 1.055 * (cl ** (1 / 2.4)) - 0.055
  }
  return [toSrgb(rLin), toSrgb(gLin), toSrgb(bLin)]
}

const ADMIN_DIR = path.resolve(import.meta.dirname, '..')
const TAILWIND_THEME_CSS = fs.readFileSync(
  path.join(ADMIN_DIR, 'node_modules/tailwindcss/theme.css'),
  'utf8',
)
const TW_COLORS = Object.fromEntries(
  Array.from(
    TAILWIND_THEME_CSS.matchAll(/--color-([a-z]+-[0-9]+):\s*oklch\(([0-9.]+)%\s+([0-9.]+)\s+([0-9.]+)\);/g),
    (m) => [m[1], oklchToSrgb(parseFloat(m[2]) / 100, parseFloat(m[3]), parseFloat(m[4]))],
  ),
)

function parseColorUtility(classString, prefix) {
  const re = new RegExp(`(?:^|\\s)(?:hover:)?${prefix}-([a-z]+-[0-9]+)(?:/([0-9]+))?(?=\\s|$)`)
  const match = classString.match(re)
  if (!match) return null
  const color = TW_COLORS[match[1]]
  if (!color) throw new Error(`Unknown Tailwind color token: ${match[1]}`)
  const alpha = match[2] ? parseInt(match[2], 10) / 100 : 1
  return { name: match[1], color, alpha }
}

function composite(fg, bg, alpha) {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ]
}

function relativeLuminance([r, g, b]) {
  const linear = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1)
  const l2 = relativeLuminance(c2)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

const BG_GRAY_800 = TW_COLORS['gray-800']
const BG_GRAY_900 = TW_COLORS['gray-900']

describe('StatusBadge', () => {
  it('renders every required semantic tone with paired background, foreground, and border classes', () => {
    for (const tone of REQUIRED_TONES) {
      for (const appearance of ['solid', 'soft']) {
        const { unmount } = render(
          <StatusBadge tone={tone} appearance={appearance}>
            {`${tone}-${appearance}`}
          </StatusBadge>,
        )
        const badge = screen.getByText(`${tone}-${appearance}`)
        expect(badge.tagName).toBe('SPAN')
        expect(badge.className).toContain('border')
        expect(badge.className).toMatch(/\bbg-/)
        expect(badge.className).toMatch(/\btext-/)
        expect(badge.className).toContain(STATUS_BADGE_TONES[tone][appearance])
        unmount()
      }
    }
  })

  it('renders decorative status dots with aria-hidden="true" and supports pulsing', () => {
    render(
      <StatusBadge tone="running" appearance="soft" size="pill" dot pulse>
        Running
      </StatusBadge>,
    )
    const badge = screen.getByText('Running')
    expect(badge.className).not.toContain('animate-pulse')
    const dot = badge.querySelector('span[aria-hidden="true"]')
    expect(dot).toBeTruthy()
    expect(dot.className).toContain(STATUS_BADGE_TONES.running.dot)
    expect(dot.className).toContain('animate-bounded-pulse')
  })

  it('falls back to muted styling for unknown tone values', () => {
    render(<StatusBadge tone="unknown-tone">Fallback</StatusBadge>)
    const badge = screen.getByText('Fallback')
    expect(badge.className).toContain(STATUS_BADGE_TONES.muted.solid)
  })

  it('renders an interactive link with trailing arrow and focus ring when `to` is provided', () => {
    render(
      <StatusBadge
        tone="warning"
        appearance="soft"
        to="/coinbase/BTC-USDC/config?tab=risk"
        title="Open Risk & Safety settings"
        aria-label="Buys blocked: drawdown pause — Open Risk & Safety settings"
      >
        Buys blocked: drawdown pause
      </StatusBadge>,
    )
    const link = screen.getByRole('link', { name: 'Buys blocked: drawdown pause — Open Risk & Safety settings' })
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=risk')
    expect(link.getAttribute('title')).toBe('Open Risk & Safety settings')
    expect(link.className).toContain('focus-visible:ring-2')
    expect(link.className).toContain('hover:border-current')
    const arrow = link.querySelector('span[aria-hidden="true"]')
    expect(arrow?.textContent).toBe('→')
  })
})

describe('getEngineStatusBadge', () => {
  it('maps every engine lifecycle state to its semantic tone and label', () => {
    expect(getEngineStatusBadge({ engineDown: true })).toEqual({ label: 'Unreachable', tone: 'unreachable' })
    expect(getEngineStatusBadge({ lifecycle: 'draining' })).toEqual({ label: 'Draining', tone: 'draining', pulse: true })
    expect(getEngineStatusBadge({ lifecycle: 'closed' })).toEqual({ label: 'Closed', tone: 'closed' })
    expect(getEngineStatusBadge({ isRunning: true, isDryRun: true })).toEqual({ label: 'Dry-Run', tone: 'dryRun', pulse: true })
    expect(getEngineStatusBadge({ isRunning: true, isDryRun: false })).toEqual({ label: 'Running', tone: 'running', pulse: true })
    expect(getEngineStatusBadge({}, { stoppedLabel: 'Off' })).toEqual({ label: 'Off', tone: 'stopped' })
    expect(
      getEngineStatusBadge(
        { lifecycle: 'closed', engineDown: true },
        { closedFirst: true, closedTone: 'muted' },
      ),
    ).toEqual({ label: 'Closed', tone: 'muted' })
  })
})

describe('Celestial tier 2D pill contrast and 3D palette preservation', () => {
  const EXPECTED_3D_TIER_COLORS = {
    satellite: '#6B7280',
    asteroid: '#92400E',
    moon: '#9CA3AF',
    planet: '#3B82F6',
    sun: '#F59E0B',
    hypergiant: '#8B5CF6',
    nebula: '#06B6D4',
    galaxy: '#EC4899',
    black_hole: '#EF4444',
  }

  it('preserves all 9 3D TIER_COLORS hex values unchanged', () => {
    expect(TIER_COLORS).toEqual(EXPECTED_3D_TIER_COLORS)
  })

  it('meets at least 4.5:1 WCAG 2.2 AA contrast for all 9 tier pill text/background pairs', () => {
    const tintAlpha = 0x22 / 255
    for (const tier of TIERS) {
      const textHex = TIER_TEXT_COLORS[tier.name]
      expect(textHex, `missing TIER_TEXT_COLORS entry for ${tier.name}`).toMatch(/^#[0-9A-Fa-f]{6}$/)
      const fg = hexToSrgb(textHex)
      const tint = hexToSrgb(TIER_COLORS[tier.name])

      const ratioOnGray800 = contrastRatio(fg, composite(tint, BG_GRAY_800, tintAlpha))
      const ratioOnGray900 = contrastRatio(fg, composite(tint, BG_GRAY_900, tintAlpha))

      expect(ratioOnGray800, `${tier.name} pill contrast on bg-gray-800`).toBeGreaterThanOrEqual(4.5)
      expect(ratioOnGray900, `${tier.name} pill contrast on bg-gray-900`).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('STATUS_BADGE_TONES WCAG 2.2 AA contrast', () => {
  it('meets at least 4.5:1 contrast for every tone and appearance on dark cards', () => {
    for (const [tone, palette] of Object.entries(STATUS_BADGE_TONES)) {
      for (const appearance of ['solid', 'soft']) {
        const classes = palette[appearance]
        const bg = parseColorUtility(classes, 'bg')
        const fg = parseColorUtility(classes, 'text')
        expect(bg, `${tone}.${appearance} missing bg utility`).toBeTruthy()
        expect(fg, `${tone}.${appearance} missing text utility`).toBeTruthy()

        const bgOnGray800 = composite(bg.color, BG_GRAY_800, bg.alpha)
        const bgOnGray900 = composite(bg.color, BG_GRAY_900, bg.alpha)
        const fgOnGray800 = composite(fg.color, bgOnGray800, fg.alpha)
        const fgOnGray900 = composite(fg.color, bgOnGray900, fg.alpha)

        expect(contrastRatio(fgOnGray800, bgOnGray800), `${tone}.${appearance} on bg-gray-800`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatio(fgOnGray900, bgOnGray900), `${tone}.${appearance} on bg-gray-900`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})

describe('Shared contrast tokens and primitives', () => {
  it('meets at least 4.5:1 contrast for every DARK_TEXT_TOKENS entry on dark and tinted surfaces', () => {
    const tintedSurfaces = {
      cyanAccent: composite(TW_COLORS['cyan-900'], BG_GRAY_800, 0.2),
      greenAccent: composite(TW_COLORS['green-900'], BG_GRAY_800, 0.2),
      amberAccent: composite(TW_COLORS['gray-700'], BG_GRAY_800, 0.3),
      yellowNote: composite(TW_COLORS['gray-700'], BG_GRAY_800, 0.2),
      purpleAccent: composite(TW_COLORS['purple-900'], BG_GRAY_800, 0.2),
      redDetail: composite(TW_COLORS['red-900'], BG_GRAY_800, 0.4),
    }

    for (const [name, token] of Object.entries(DARK_TEXT_TOKENS)) {
      const fg = parseColorUtility(token, 'text')
      expect(fg, `DARK_TEXT_TOKENS.${name} missing text utility`).toBeTruthy()
      expect(fg.alpha, `DARK_TEXT_TOKENS.${name} must not alpha-dim text`).toBe(1)

      expect(contrastRatio(fg.color, BG_GRAY_800), `${name} on bg-gray-800`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(fg.color, BG_GRAY_900), `${name} on bg-gray-900`).toBeGreaterThanOrEqual(4.5)
      if (tintedSurfaces[name]) {
        expect(contrastRatio(fg.color, tintedSurfaces[name]), `${name} on tinted surface`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('meets at least 3.0:1 non-text contrast for every DARK_BOUNDARY_TOKENS entry on dark surfaces', () => {
    for (const [name, token] of Object.entries(DARK_BOUNDARY_TOKENS)) {
      const border = parseColorUtility(token, 'border')
      expect(border, `DARK_BOUNDARY_TOKENS.${name} missing border utility`).toBeTruthy()

      expect(contrastRatio(border.color, BG_GRAY_800), `${name} on bg-gray-800`).toBeGreaterThanOrEqual(3.0)
      expect(contrastRatio(border.color, BG_GRAY_900), `${name} on bg-gray-900`).toBeGreaterThanOrEqual(3.0)
    }
  })

  it('keeps DARK_SURFACE_TOKENS muted surfaces at >= 4.5:1 for secondary dark-theme text', () => {
    for (const [name, token] of Object.entries(DARK_SURFACE_TOKENS)) {
      expect(token, `${name} must not use container opacity dimming`).not.toMatch(/\bopacity-/)
      const bg = parseColorUtility(token, 'bg')
      expect(bg, `${name} missing bg utility`).toBeTruthy()
      const surfaceOnGray800 = composite(bg.color, BG_GRAY_800, bg.alpha)
      expect(contrastRatio(TW_COLORS['gray-300'], surfaceOnGray800), `text-gray-300 on ${name}`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(TW_COLORS['gray-400'], surfaceOnGray800), `text-gray-400 on ${name}`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('meets at least 4.5:1 contrast for every pnlColorClass output on dark cards', () => {
    for (const sample of [10, 0, -10, Number.NaN]) {
      const fg = parseColorUtility(pnlColorClass(sample), 'text')
      expect(fg).toBeTruthy()
      expect(contrastRatio(fg.color, BG_GRAY_800), `pnlColorClass(${sample}) on bg-gray-800`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(fg.color, BG_GRAY_900), `pnlColorClass(${sample}) on bg-gray-900`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('supports visually hidden labels and >= 3.0:1 OFF border on ToggleSwitch', () => {
    render(<ToggleSwitch label="Enable feed" hideLabel checked={false} onChange={() => {}} />)
    const toggle = screen.getByRole('switch', { name: 'Enable feed' })
    expect(toggle.className).toContain('min-h-11')
    expect(toggle.className).toContain('min-w-11')
    const labelEl = screen.getByText('Enable feed')
    expect(labelEl.className).toContain('sr-only')
    const track = toggle.querySelector('span')
    expect(track.className).toContain(DARK_BOUNDARY_TOKENS.inactiveControl)
  })
})

describe('ESLint contrast guardrails', () => {
  it('rejects text-red-500 and alpha-dimmed accent text classes while allowing compliant tokens', async () => {
    const eslint = new ESLint({
      cwd: ADMIN_DIR,
      overrideConfigFile: path.join(ADMIN_DIR, 'eslint.config.js'),
    })
    const virtualFile = path.join(ADMIN_DIR, 'src/components/__contrast_guardrail_check__.jsx')

    const badSamples = [
      'export function A() { return <span className="text-red-500">-1.2%</span> }',
      'export function B() { return <span className="text-cyan-400/70">Annual</span> }',
      'export function C() { return <span className="text-yellow-600/70">(orphan)</span> }',
      'export function D() { return <span className="text-purple-400/70">Stats</span> }',
      'export function E() { return <span className="text-red-400/80">Denied</span> }',
      'export function F() { return <input className="placeholder-gray-400" /> }',
    ]
    for (const code of badSamples) {
      const [result] = await eslint.lintText(code, { filePath: virtualFile })
      const contrastErrors = result.messages.filter((m) => m.ruleId === 'no-restricted-syntax' && m.message.includes('4.5:1'))
      expect(contrastErrors.length, `expected ESLint contrast error for: ${code}`).toBeGreaterThan(0)
    }

    const goodCode = 'export function Ok() { return <span className="text-red-400 text-cyan-300 text-purple-300">OK</span> }'
    const [okResult] = await eslint.lintText(goodCode, { filePath: virtualFile })
    expect(okResult.errorCount).toBe(0)
  })
})
