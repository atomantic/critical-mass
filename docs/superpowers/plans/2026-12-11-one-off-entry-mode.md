# One-off Entry Mode Implementation Plan

**Goal:** Switch a fund between single orders and a ladder from the fund page
for one cycle (or one ladder), without writing config.entryMode.

**Spec:** docs/superpowers/specs/2026-12-11-one-off-entry-mode-design.md

## Task 1: Engine override
- `regime-state-store.js` default `entryModeOverride: null`; add the typedef in `types.js`.
- `regime-pure-helpers.js` `resolveEffectiveEntryMode`: `'reactive'` returns reactive, `'ladder'` returns ladder, otherwise the existing rule.
  - Tests in `tests/regime-entry.test.js`.
- `ladder-admission.js` `endOneOffLadderIfFilled(positionState)`: when the override is `'ladder'`, `ladderActive` is set and no rung is pending, clear the ladder fields and the override and return true.
  - Called after a ladder fill is booked in `regime-buy-booking.js`.
  - Tests: a one-off ladder ends on its last fill; a configured ladder stays active.
- `regime-operator-actions.js`:
  - rebuild sets `'ladder'` when the saved mode is not ladder, else null;
  - preview and rebuild no longer refuse a non-ladder saved mode;
  - cancel sets `'reactive'` when the saved mode is ladder or Auto-Switch is on, else null, and never calls `updateRegimeConfig`.
  - Tests in `tests/ladder-rebuild-safety.test.js` and `tests/regime-operator-actions.test.js`.
- `regime-engine.js` `resetCycleLocked` clears the override.
- `updateATH` runs in either mode, so a one-off ladder has an ATH floor.
- Status exposes `entryModeOverride`.

## Task 2: Fund page
- `EntryModeSwitch` sits in `LadderPanel` with `[Single orders | Ladder]`, using aria-pressed on the running mode and showing "(saved: …)".
  - Single orders calls the dashboard's `handleCancelLadder`.
  - Ladder opens the panel.
- `LadderPanel` is available whenever the engine runs. It no longer needs the saved mode to be ladder.
- Cancel button copy changes to "Cancel Ladder → Single Orders"; the confirmation copy says the saved mode is unchanged.
- Admin tests cover the switch and the panel opening while the saved mode is reactive.

## Gate
Changelog fragment, lint:admin, test:admin, typecheck, build, npm test, /simplify, PR with auto-merge.
