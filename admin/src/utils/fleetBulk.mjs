export const BULK_ACTIONS = {
  stop: {
    id: 'stop',
    apiAction: 'stop',
    label: 'Stop',
    pastTense: 'Stopped',
    busyLabel: 'Stopping…',
    confirmVariant: 'destructive',
    variant: 'danger',
    // A pending automatic start is stopped too, so it does not start later.
    isEligible: (card) => isFundSelectable(card) && (card.isRunning === true || Boolean(card.startup)),
    skipReason: (card) => (card.isRunning || card.startup ? null : 'already stopped'),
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
    expectedLifecycle: 'draining',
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
    && !card.stale
    && !card.probeFailed
    && !card.engineDown
    && card.lifecycle !== 'closed'
  )
}

export function getFundSelectionDisabledReason(card, { pendingAction = null, selectionDisabled = false } = {}) {
  if (selectionDisabled) return 'Selection unavailable while a bulk action is in progress'
  if (pendingAction) return 'Selection unavailable while an engine action is in progress'
  if (!card) return 'Selection unavailable'
  if (card.statusPending) return 'Selection unavailable while fund status is loading'
  if (card.statusUnavailable || card.engineDown) return 'Selection unavailable while engine is offline'
  if (card.probeFailed) return 'Selection unavailable while status probe is failing'
  if (card.stale) return 'Selection unavailable while fund status is stale'
  if (card.lifecycle === 'closed') return 'Selection unavailable for closed funds'
  return null
}

function getFundUnselectableReason(card) {
  if (!card) return 'no longer in fleet'
  if (card.lifecycle === 'closed') return 'closed'
  if (card.probeFailed) return 'status probe failed'
  if (card.stale) return 'status stale'
  if (card.engineDown) return 'engine unreachable'
  if (card.statusUnavailable) return 'status unavailable'
  if (card.statusPending) return 'status loading'
  return null
}

export function freezeBulkTarget(card) {
  return {
    key: card.key,
    exchange: card.exchange,
    pair: card.pair,
    isDryRun: Boolean(card.isDryRun),
    isRunning: Boolean(card.isRunning),
    lifecycle: card.lifecycle || 'active',
    ...(card.startup ? { startState: card.startup.state } : {}),
  }
}

export function revalidateBulkTargets(confirmedTargets, cardByKey, visibleKeySet, actionId, pendingKeys) {
  const spec = BULK_ACTIONS[actionId]
  if (!spec || !Array.isArray(confirmedTargets)) {
    return { ready: [], invalidated: [] }
  }
  const ready = []
  const invalidated = []
  for (const target of confirmedTargets) {
    const current = cardByKey?.get(target.key)
    if (!current) {
      invalidated.push({ target, reason: 'no longer in fleet' })
      continue
    }
    const unselectableReason = getFundUnselectableReason(current)
    if (unselectableReason) {
      invalidated.push({ target, reason: unselectableReason })
      continue
    }
    if (visibleKeySet && !visibleKeySet.has(target.key)) {
      invalidated.push({ target, reason: 'filtered out of view' })
      continue
    }
    if (pendingKeys && (pendingKeys instanceof Set ? pendingKeys.has(target.key) : Boolean(pendingKeys[target.key]))) {
      invalidated.push({ target, reason: 'action already in progress' })
      continue
    }
    if (Boolean(current.isDryRun) !== Boolean(target.isDryRun)) {
      invalidated.push({ target, reason: 'mode changed (Live / Dry-Run)' })
      continue
    }
    if (!spec.isEligible(current)) {
      invalidated.push({ target, reason: spec.skipReason(current) || 'no longer eligible' })
      continue
    }
    ready.push(target)
  }
  return { ready, invalidated }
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
        reason: getFundUnselectableReason(card) || spec.skipReason(card) || 'ineligible',
      })
    }
  }
  return { eligible, skipped }
}
