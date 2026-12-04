import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { DurationInput, FormInput, FormSelect, inputClassName } from '../src/components/ui/FormControls'

const tokens = (className) => className.split(/\s+/)

describe('inputClassName', () => {
  it.each(['compact', 'standard'])('has the focus ring and invalid border and no width for %s', (density) => {
    const classes = tokens(inputClassName(density))
    expect(classes).toContain('focus-visible:ring-2')
    expect(classes).toContain('focus-visible:ring-blue-400')
    expect(classes).toContain('aria-invalid:border-red-500')
    expect(classes.filter(c => /^(w-|min-w-|max-w-)/.test(c))).toEqual([])
  })

  it('defaults to compact', () => {
    expect(inputClassName()).toBe(inputClassName('compact'))
    expect(inputClassName('standard')).not.toBe(inputClassName('compact'))
  })
})

describe('FormInput and FormSelect', () => {
  it('add w-full and controlClassName to the shared string', () => {
    render(
      <>
        <FormInput label="Name" value="a" onChange={() => {}} density="standard" controlClassName="min-h-11 font-mono" />
        <FormSelect label="Pick" value="x" onChange={() => {}} options={[{ value: 'x', label: 'X' }]} controlClassName="min-h-11" />
      </>
    )
    const input = tokens(screen.getByLabelText('Name').className)
    for (const c of ['w-full', 'min-h-11', 'font-mono', ...tokens(inputClassName('standard'))]) expect(input).toContain(c)
    const select = tokens(screen.getByLabelText('Pick').className)
    for (const c of ['w-full', 'min-h-11', ...tokens(inputClassName('compact'))]) expect(select).toContain(c)
  })
})

describe('DurationInput', () => {
  it.each(['compact', 'standard'])('follows the %s density', (density) => {
    render(<DurationInput label="Wait" value={60000} onChange={() => {}} density={density} hint="a hint" />)
    const shared = tokens(inputClassName(density))
    const input = tokens(screen.getByLabelText('Wait').className)
    const unit = tokens(screen.getByLabelText('Wait unit').className)
    for (const c of [...shared, 'min-w-0', 'flex-1']) expect(input).toContain(c)
    for (const c of shared) expect(unit).toContain(c)
    expect(screen.getByText('Wait').className).toContain(density === 'standard' ? 'text-sm' : 'text-xs')
  })
})
