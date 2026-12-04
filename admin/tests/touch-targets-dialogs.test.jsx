import React from 'react'
import { expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import { TOUCH_TARGET } from '../src/components/ui/touchTarget'

const TOUCH_CLASSES = ['min-h-11', 'min-w-11', 'md:pointer-fine:min-h-0', 'md:pointer-fine:min-w-0']
const expectTouchSized = (el) => TOUCH_CLASSES.forEach(c => expect(el.className).toContain(c))

it('shared TOUCH_TARGET constant carries the Button.jsx touch idiom', () => {
  TOUCH_CLASSES.forEach(c => expect(TOUCH_TARGET).toContain(c))
})

it('gives the AuthDeniedBanner Resume button a touch-sized target', () => {
  render(<AuthDeniedBanner health={{ mode: 'AUTH_DENIED' }} handleResumeFromAuthDenied={() => {}} resumingAuth={false} />)
  expectTouchSized(screen.getByRole('button', { name: 'Resume' }))
})
