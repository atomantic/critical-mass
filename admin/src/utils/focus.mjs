/**
 * Whether focus is inside one of `nodes`, or already on <body> — so removing
 * them may move it. False once the operator has put focus somewhere else.
 */
export const focusIsWithin = (...nodes) =>
  document.activeElement === document.body || nodes.some(node => node?.contains(document.activeElement))
