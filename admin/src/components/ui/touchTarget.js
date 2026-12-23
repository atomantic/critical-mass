// Keep 44px targets at every width for coarse pointers and on narrow screens.
// Only a fine primary pointer at md+ opts into compact 24px desktop controls (WCAG 2.5.8).
export const TOUCH_TARGET_RESET = 'md:pointer-fine:min-h-6 md:pointer-fine:min-w-6'
export const TOUCH_TARGET = `min-h-11 min-w-11 ${TOUCH_TARGET_RESET} inline-flex items-center justify-center`
export const CHECKBOX_TARGET = 'min-h-6 min-w-6 shrink-0'
