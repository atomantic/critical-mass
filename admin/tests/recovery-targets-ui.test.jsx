import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import TargetModeBadge from '../src/components/regime/TargetModeBadge'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import MacroRegimePanel from '../src/components/regime/MacroRegimePanel'
import { CollapseAllConfirmation } from '../src/components/regime/RegimeActionConfirmations'

describe('recovery targets UI', () => {
  it.each([
    [{ targetMode: 'recovery', recovery: { source: 'ema200h' } }, '200h EMA'],
    [{ targetMode: 'recovery', recovery: { source: 'floor' } }, 'Min profit'],
    [{ targetMode: 'manual', recovery: null }, 'Manual'],
  ])('labels a body TP by its target mode', (body, text) => {
    render(<TargetModeBadge body={body} />)
    expect(screen.getByText(text)).toBeTruthy()
  })

  it('titles the badges', () => {
    const { rerender } = render(<TargetModeBadge body={{ targetMode: 'recovery', recovery: { source: 'ema20d' } }} />)
    expect(screen.getByTitle('Recovery target: 20d EMA')).toBeTruthy()
    rerender(<TargetModeBadge body={{ targetMode: 'manual', recovery: null }} />)
    expect(screen.getByTitle('Target set by hand')).toBeTruthy()
  })

  it('labels nothing for markup bodies or a missing body', () => {
    const { container, rerender } = render(<TargetModeBadge body={{ targetMode: 'markup', recovery: null }} />)
    expect(container.textContent).toBe('')
    rerender(<TargetModeBadge body={undefined} />)
    expect(container.textContent).toBe('')
  })

  it('offers Use automatic target only for a manual target', () => {
    const onClearManual = vi.fn()
    const tp = { bodyId: 'b1', bodyLabel: 'b1', mode: 'pct', inputValue: '12', priceValue: '57000', avgPrice: 51405, targetMode: 'manual' }
    const { rerender } = render(<TpEditDialog tp={tp} setTp={() => {}} busy={false} onSubmit={() => {}} onClearManual={onClearManual} />)
    fireEvent.click(screen.getByRole('button', { name: 'Use automatic target' }))
    expect(onClearManual).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Hands this sell back to the engine.')).toBeTruthy()
    rerender(<TpEditDialog tp={{ ...tp, targetMode: 'recovery' }} setTp={() => {}} busy={false} onSubmit={() => {}} onClearManual={onClearManual} />)
    expect(screen.queryByRole('button', { name: 'Use automatic target' })).toBeNull()
  })

  it('shows recovery levels in the macro panel when the setting is on', () => {
    const macro = { mode: 'RANGING', stale: false, score: 0, recoveryLevels: { ema200h: 56500, ema20d: null, ema50d: 66400 } }
    const { rerender } = render(<MacroRegimePanel config={{ macroEnabled: true, recoveryTargetsEnabled: true }} macro={macro} />)
    expect(screen.getByText('Recovery levels')).toBeTruthy()
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
    rerender(<MacroRegimePanel config={{ macroEnabled: true, recoveryTargetsEnabled: false }} macro={macro} />)
    expect(screen.queryByText('Recovery levels')).toBeNull()
  })

  it('shows a dash for every level when the status carries no recoveryLevels', () => {
    const macro = { mode: 'RANGING', stale: false, score: 0 }
    render(<MacroRegimePanel config={{ macroEnabled: true, recoveryTargetsEnabled: true }} macro={macro} />)
    expect(screen.getByText('Recovery levels')).toBeTruthy()
    expect(screen.getAllByText('—')).toHaveLength(3)
  })

  it('explains recovery targets in the Collapse All confirmation when enabled', () => {
    const { rerender } = render(<CollapseAllConfirmation open busy={false} bodyCount={3} recoveryTargetsEnabled onClose={() => {}} onConfirm={() => {}} />)
    expect(screen.getByText(/qualifies for Recovery Targets/)).toBeTruthy()
    rerender(<CollapseAllConfirmation open busy={false} bodyCount={3} onClose={() => {}} onConfirm={() => {}} />)
    expect(screen.queryByText(/qualifies for Recovery Targets/)).toBeNull()
  })
})
