# Ladder to a target price (one-off) — short design

Approved by the operator on 2026-12-10.

**Intent:** when rebuilding a ladder, the operator wants to say "ladder down to $X" instead of
working it out backwards through ATH Drop %. This applies to one ladder only.

**Approaches:** (1) a standing "Target price" floor setting saved with the fund. (2) A one-off
target for a single manual rebuild. The operator picked (2): automatic ladders keep using the
saved ATH Drop %.

**Design**
- The Rebuild Ladder panel gets an optional **Target price (this ladder only)** field. It is not
  saved. When it is set, the ladder floor is that price instead of ATH × (1 − ATH Drop % / 100), and
  the ATH Drop % field says it is not used for this ladder.
- The top rung, spacing mode, min spacing, size mode, budget and every cap work as they do today.
  Only the floor changes.
- Preview (`GET …/regime/preview-ladder?floorPrice=X`) and Place (`POST …/regime/rebuild-ladder`
  with body `{ settings, floorPrice }`) both carry the target. The panel's preview key includes it,
  so you can only place the ladder you previewed.
- The engine refuses a target that is not a positive number, or that is at or above the current
  price: "Target price $X must be below the current price $Y."
- **How long it lasts:** its rungs stay until they fill, you cancel or rebuild, or a take-profit
  closes the cycle. Automatic ladder entry places a new ladder only when no ladder orders remain,
  and it uses the saved ATH Drop %.

**Non-goals:** no saved setting, no change to automatic ladders, no change to the ladder top.
