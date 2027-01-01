// A fund the engine should be running but has not started. The other start
// states ('stopped' by the operator, 'running') need no special display.
export const START_LABELS = Object.freeze({
  starting: 'Starting',
  retrying: 'Start failed, retrying',
  blocked: 'Start blocked',
})

export const pendingStart = (startup) => (Object.hasOwn(START_LABELS, startup?.state) ? startup : null)
