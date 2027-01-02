import { useState } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { checkboxClassName, DurationInput, FormCheckbox, FormInput, FormSelect, inputClassName } from '../src/components/ui/FormControls'
import ToggleSwitch from '../src/components/ui/ToggleSwitch'
import RegimeField from '../src/components/config/RegimeField'
import { REGIME_FIELDS } from '../../shared/regime-fields.mjs'

const tokens = (className) => className.split(/\s+/)

describe('inputClassName', () => {
  it.each(['compact', 'standard'])('has high-contrast border, focus ring, invalid border, and no width for %s', (density) => {
    const classes = tokens(inputClassName(density))
    expect(classes).toContain('border-gray-400')
    expect(classes).not.toContain('border-gray-600')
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

describe('checkboxClassName and FormCheckbox', () => {
  it('provides >= 3.0:1 unchecked border, checked fill, focus ring, and forced-colors fallback', () => {
    const classes = tokens(checkboxClassName())
    expect(classes).toContain('appearance-none')
    expect(classes).toContain('forced-colors:appearance-auto')
    expect(classes).toContain('bg-gray-900')
    expect(classes).toContain('border')
    expect(classes).toContain('border-gray-500')
    expect(classes).toContain('checked:bg-cyan-600')
    expect(classes).toContain('checked:border-cyan-600')
    expect(classes).toContain('focus-visible:outline-hidden')
    expect(classes).toContain('focus-visible:ring-2')
    expect(classes).toContain('focus-visible:ring-blue-400')
  })

  it('wires native checkbox, label, hint, and boolean onChange callback', () => {
    const onChange = vi.fn()
    render(<FormCheckbox name="dryRun" label="Start in dry-run" hint="No real orders" checked={false} onChange={onChange} />)
    const checkbox = screen.getByRole('checkbox', { name: 'Start in dry-run' })
    expect(checkbox.tagName).toBe('INPUT')
    expect(checkbox.type).toBe('checkbox')
    expect(checkbox.checked).toBe(false)
    expect(checkbox.getAttribute('name')).toBe('dryRun')
    const hintId = checkbox.getAttribute('aria-describedby')
    expect(hintId).toBeTruthy()
    expect(document.getElementById(hintId)?.textContent).toBe('No real orders')
    for (const c of tokens(checkboxClassName())) expect(tokens(checkbox.className)).toContain(c)

    fireEvent.click(checkbox)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('wires disabledReason to title, aria-describedby, and muted dashed styling even with sr-only labels', () => {
    const { rerender } = render(
      <FormCheckbox
        label="Select Coinbase BTC-USDC"
        labelClassName="sr-only"
        checked={false}
        disabled
        disabledReason="Selection unavailable while engine is offline"
        onChange={() => {}}
      />,
    )
    const checkbox = screen.getByRole('checkbox', { name: 'Select Coinbase BTC-USDC' })
    expect(checkbox.disabled).toBe(true)
    expect(checkbox.getAttribute('title')).toBe('Selection unavailable while engine is offline')
    expect(tokens(checkbox.className)).toContain('disabled:border-dashed')
    expect(tokens(checkbox.className)).toContain('disabled:cursor-not-allowed')
    expect(checkbox.parentElement?.className).toContain('cursor-not-allowed')
    expect(checkbox.parentElement?.getAttribute('title')).toBe('Selection unavailable while engine is offline')

    const describedById = checkbox.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    expect(document.getElementById(describedById)?.textContent).toBe('Selection unavailable while engine is offline')

    // Re-enabling clears the disabledReason tooltip and description
    rerender(
      <FormCheckbox
        label="Select Coinbase BTC-USDC"
        labelClassName="sr-only"
        checked={false}
        disabled={false}
        disabledReason="Selection unavailable while engine is offline"
        onChange={() => {}}
      />,
    )
    expect(checkbox.disabled).toBe(false)
    expect(checkbox.getAttribute('title')).toBeNull()
    expect(checkbox.getAttribute('aria-describedby')).toBeNull()
  })
})

describe('ToggleSwitch', () => {
  it('renders high-contrast unchecked track, default cyan-600 checked track, and focus-visible ring', () => {
    const { rerender } = render(<ToggleSwitch label="Auto mode" checked={false} onChange={() => {}} />)
    const button = screen.getByRole('switch', { name: 'Auto mode' })
    expect(tokens(button.className)).toContain('focus-visible:outline-hidden')
    expect(tokens(button.className)).toContain('focus-visible:ring-2')
    expect(tokens(button.className)).toContain('focus-visible:ring-blue-400')

    const track = button.firstElementChild
    const thumb = track.firstElementChild
    expect(tokens(track.className)).toContain('bg-gray-700')
    expect(tokens(track.className)).toContain('border-gray-400')
    expect(tokens(thumb.className)).toContain('bg-white')

    rerender(<ToggleSwitch label="Auto mode" checked={true} onChange={() => {}} />)
    expect(tokens(track.className)).toContain('bg-cyan-600')
    expect(tokens(thumb.className)).toContain('bg-white')
  })

  it('uses a dark thumb on bright warning tracks such as bg-yellow-500', () => {
    render(<ToggleSwitch label="Dry Run" checked={true} colorOn="bg-yellow-500" onChange={() => {}} />)
    const button = screen.getByRole('switch', { name: 'Dry Run' })
    const track = button.firstElementChild
    const thumb = track.firstElementChild
    expect(tokens(track.className)).toContain('bg-yellow-500')
    expect(tokens(thumb.className)).toContain('bg-gray-900')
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

  it('supports layout="inline" for compact toolbar headers without forcing w-full', () => {
    render(
      <FormSelect
        id="inline-filter"
        label="Alert filter"
        layout="inline"
        value="all"
        onChange={() => {}}
        error="Invalid filter."
        errorRole="alert"
        options={[{ value: 'all', label: 'All' }, { value: 'critical', label: 'Critical' }]}
      />,
    )
    const select = screen.getByLabelText('Alert filter')
    const label = document.querySelector('label[for="inline-filter"]')
    expect(label?.textContent).toBe('Alert filter')
    expect(label?.parentElement?.className).toContain('flex')
    expect(tokens(select.className)).not.toContain('w-full')
    expect(select.getAttribute('aria-invalid')).toBe('true')
    expect(select.getAttribute('aria-describedby')).toBe('inline-filter-error')
    expect(screen.getByRole('alert').textContent).toBe('Invalid filter.')
  })

  it('defaults multiline FormInput to 4 rows with vertical resize and respects explicit resize overrides', () => {
    render(
      <>
        <FormInput label="Keywords" multiline value="btc" onChange={() => {}} />
        <FormInput label="Private Key" multiline rows={5} controlClassName="resize-none font-mono" value="" onChange={() => {}} />
      </>,
    )
    const keywords = screen.getByLabelText('Keywords')
    expect(keywords.tagName).toBe('TEXTAREA')
    expect(keywords.getAttribute('rows')).toBe('4')
    expect(tokens(keywords.className)).toContain('resize-y')

    const privateKey = screen.getByLabelText('Private Key')
    expect(privateKey.tagName).toBe('TEXTAREA')
    expect(privateKey.getAttribute('rows')).toBe('5')
    expect(tokens(privateKey.className)).toContain('resize-none')
    expect(tokens(privateKey.className)).not.toContain('resize-y')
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

describe('number entry (#3174)', () => {
  let saved
  function Field({ initial, name = 'maxUsdcDeployed' }) {
    const [value, setValue] = useState(initial)
    saved = value
    return <RegimeField field={REGIME_FIELDS.find(f => f.key === name)} value={value} onChange={setValue} quoteCurrency="USDC" baseCurrency="BTC" />
  }
  function Duration({ initial }) {
    const [value, setValue] = useState(initial)
    saved = value
    return <DurationInput label="Wait" value={value} onChange={setValue} />
  }
  const input = () => screen.getByRole('textbox')
  const enter = text => fireEvent.change(input(), { target: { value: text } })
  const typeKeys = text => { for (let i = 1; i <= text.length; i++) enter(text.slice(0, i)) }

  it.each([
    ['25,000', 25000], ['1,000', 1000], ['1,234,567.5', 1234567.5], [' 250 ', 250],
    ['1.', 1], ['.5', 0.5], ['1e3', 1000], ['0', 0],
  ])('commits %s as %s, typed or pasted', (text, number) => {
    const { unmount } = render(<Field initial={500} />)
    enter(text)
    expect(saved).toBe(number)
    expect(input().getAttribute('aria-invalid')).not.toBe('true')
    unmount()
    render(<Field initial={500} />)
    typeKeys(text)
    expect(saved).toBe(number)
    expect(input().value).toBe(text)
  })

  it.each(['0,5', '0,500', '25,00', '1.5.2', '2,5000', '1,000,5', '$25000', '-', '1e', '12abc', '5 000'])(
    'keeps the earlier value and marks the field invalid for %s, typed or pasted', text => {
      const { unmount } = render(<Field initial={500} />)
      enter(text)
      expect(saved).toBe(500)
      unmount()
      render(<Field initial={500} />)
      typeKeys(text)
      expect(saved).toBe(500)
      expect(input().value).toBe(text)
      expect(input().getAttribute('aria-invalid')).toBe('true')
      fireEvent.blur(input())
      expect(input().value).toBe('500')
      expect(input().getAttribute('aria-invalid')).not.toBe('true')
    })

  it('keeps the earlier value while the field is emptied, without marking it invalid', () => {
    render(<Field initial={500} />)
    for (const text of ['50', '5', '']) enter(text)
    expect(saved).toBe(500)
    expect(input().value).toBe('')
    expect(input().getAttribute('aria-invalid')).not.toBe('true')
    enter('7')
    expect(saved).toBe(7)
    fireEvent.blur(input())
    enter('7,')
    expect(saved).toBe(7)
  })

  it('puts back a stored value exactly, without the rounding applied to typed ones', () => {
    render(<Field initial={0.755} name="mergeProximityScale" />)
    typeKeys('0,9')
    expect(saved).toBe(0.755)
  })

  it('applies the same rules to a duration', () => {
    render(<Duration initial={90000} />)
    typeKeys('1,200')
    expect(saved).toBe(1200000)
    fireEvent.blur(input())
    typeKeys('0,5')
    expect(saved).toBe(1200000)
    expect(input().getAttribute('aria-invalid')).toBe('true')
    fireEvent.blur(input())
    expect(input().value).toBe('1200')
  })
})
