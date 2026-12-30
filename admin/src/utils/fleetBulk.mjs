export const BULK_ACTIONS = {
  stop: {
    id: 'stop',
    apiAction: 'stop',
    label: 'Stop',
    pastTense: 'Stopped',
    busyLabel: 'Stopping…',
    confirmVariant: 'destructive',
    variant: 'danger',
    isEligible: (card) => isFundSelectable(card) && card.isRunning === true,
    skipReason: (card) => (card.isRunning ? null : 'already stopped'),
    describeConfirm: (count) =>
      `Stop the regime engine for ${count === 1 ? 'this fund' : `these ${count} funds`}? Open take-profit orders remain on the exchange.`,
  },
  start: {
    id: 'start',
    apiAction: 'start',
    label: 'Start',
    pastTense: 'Started',
    busyLabel: 'Starting…',
    confirmVariant: 'success',
    variant: 'default',
    isEligible: (card) => isFundSelectable(card) && card.isRunning !== true,
    skipReason: (card) => (card.isRunning ? 'already running' : null),
    describeConfirm: (count) =>
      `Start the regime engine for ${count === 1 ? 'this fund' : `these ${count} funds`}?`,
  },
  reactivate: {
    id: 'reactivate',
    apiAction: 'reopen',
    label: 'Reactivate',
    pastTense: 'Reactivated',
    busyLabel: 'Reactivating…',
    confirmVariant: 'success',
    variant: 'default',
    isEligible: (card) => isFundSelectable(card) && card.lifecycle === 'draining',
    skipReason: (card) => (card.lifecycle === 'draining' ? null : 'not draining'),
    describeConfirm: (count) =>
      `Reactivate ${count === 1 ? 'this draining fund' : `these ${count} draining funds`} so new entries are allowed again?`,
  },
}

export function isFundSelectable(card) {
  return Boolean(
    card
    && !card.statusPending
    && !card.statusUnavailable
    && !card.engineDown
    && card.lifecycle !== 'closed'
  )
}

export function countEligibleBulkActions(selectedCards) {
  let stop = 0
  let start = 0
  let reactivate = 0
  for (const card of selectedCards) {
    if (BULK_ACTIONS.stop.isEligible(card)) stop += 1
    if (BULK_ACTIONS.start.isEligible(card)) start += 1
    if (BULK_ACTIONS.reactivate.isEligible(card)) reactivate += 1
  }
  return { stop, start, reactivate }
}

export function partitionBulkTargets(selectedCards, actionId) {
  const spec = BULK_ACTIONS[actionId]
  if (!spec) return { eligible: [], skipped: [] }
  const eligible = []
  const skipped = []
  for (const card of selectedCards) {
    if (spec.isEligible(card)) {
      eligible.push(card)
    } else {
      skipped.push({
        card,
        reason: spec.skipReason(card) || 'ineligible',
      })
    }
  }
  return { eligible, skipped }
}
