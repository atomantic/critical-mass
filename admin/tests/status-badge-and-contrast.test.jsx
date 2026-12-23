import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import StatusBadge from '../src/components/ui/StatusBadge'
import { STATUS_BADGE_TONES, getEngineStatusBadge } from '../src/components/ui/statusBadgeTones.mjs'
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

// Tailwind v4 bg-gray-800 (#1e2939) and bg-gray-900 (#101828) sRGB approximations.
const BG_GRAY_800 = hexToSrgb('#1e2939')
const BG_GRAY_900 = hexToSrgb('#101828')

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
    expect(badge.className).toContain('animate-pulse')
    const dot = badge.querySelector('span[aria-hidden="true"]')
    expect(dot).toBeTruthy()
    expect(dot.className).toContain(STATUS_BADGE_TONES.running.dot)
  })

  it('falls back to muted styling for unknown tone values', () => {
    render(<StatusBadge tone="unknown-tone">Fallback</StatusBadge>)
    const badge = screen.getByText('Fallback')
    expect(badge.className).toContain(STATUS_BADGE_TONES.muted.solid)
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
