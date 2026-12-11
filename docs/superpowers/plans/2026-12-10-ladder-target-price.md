# Ladder Target Price Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** One-off ladder floor at an operator-entered target price.
**Architecture:** `floorPrice` travels panel → route → IPC → operator action → `buildLadderFromMarket` → calculator context, and overrides only the ATH floor.
**Tech Stack:** Node 26 CommonJS, Express 5 routes, React 19 admin.
**Spec:** `docs/superpowers/specs/2026-12-10-ladder-target-price-design.md`

## Global Constraints
- Saved settings and automatic ladder entry are unchanged. `floorPrice` is never written to config.
- `floorPrice` must be finite and > 0 (route 400 otherwise), and below the last price (engine refusal).

## Review Focus
1. A target at or above the price → refused with both prices (engine test).
2. A preview with target A cannot place target B (panel test).
3. Clearing the target goes back to the ATH floor (panel test: no `floorPrice` in the query).
4. Automatic ladder entry is unaffected: the `buildLadderFromMarket` default stays the ATH floor (calculator test).
5. A malformed `floorPrice` query or body → 400 (route test).

### Task 1: Calculator and engine
**Files:** `src/regime/ladder-calculator.js` (`buildLadder` uses `context.floorPrice`), `src/regime/regime-engine.js` (`buildLadderFromMarket(..., settings, floorPrice)` passes it in context), `src/regime/regime-operator-actions.js` (`previewLadder(settings, { floorPrice } = {})`, `rebuildLadder(settings, { floorPrice } = {})`; rebuild hands `planAdmittedLadder` a wrapper that forwards `floorPrice`; preview returns `floorPrice` and `floorSource: 'target'|'ath'`), `src/ipc/regime-ipc-handlers.js` (forward `floorPrice`).
**Tests:** `tests/ladder-calculator*.test.js` (floor = target; no target → ATH floor), `tests/regime-operator-actions.test.js` (preview passes `floorPrice`; a target ≥ price is refused for both preview and rebuild), `tests/regime-ipc-handlers.test.js` (forwarding).
- [ ] Write the failing tests → run → implement → run → commit.

### Task 2: Routes
**Files:** `src/routes/regime-routes.js`. Preview reads the `floorPrice` query, rebuild reads `body.floorPrice`. Validate finite > 0, else `rejectRequest('floorPrice must be a positive number')`. The payload is `{ settings?, floorPrice? }`.
**Tests:** `tests/regime-routes-control.test.js`.
- [ ] Write the failing tests → run → implement → run → commit.

### Task 3: Panel
**Files:** `admin/src/components/regime/LadderPanel.jsx`. Separate `target` state (not in the draft). The preview key is `JSON.stringify({ draft, target })`. Send `floorPrice` in the preview query and the place body when set. ATH Drop % hint: "Not used: target price set". An invalid target makes the inputs invalid.
**Tests:** `admin/tests/regime-dashboard-forms.test.jsx`.
- [ ] Write the failing tests → run → implement → run → commit, then changelog, the full gate, `/simplify`, PR, auto-merge.
