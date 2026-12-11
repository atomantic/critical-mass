# One-off entry mode from the fund page

## Why
The operator wants to switch a fund between single orders and a ladder from the
fund page without editing the saved Entry Mode. Today a cycle keeps the mode it
started in while it holds the asset, so editing config does nothing until the
cycle closes. The only way out is **Cancel Ladder → Reactive**, and that writes
`entryMode: 'reactive'` to config, so the operator has to go back to config and
turn ladder on again.

## Behaviour (approved)
- **Saved mode** stays `config.entryMode`, set on the config page only.
- **One-off mode** is a per-cycle override in fund state:
  `positionState.entryModeOverride: null | 'ladder' | 'reactive'`. It is never
  written to config.
  - `'ladder'`: a ladder placed from the page while the saved mode is not ladder.
    When its last rung fills, or it is cancelled, the fund goes back to single
    orders.
  - `'reactive'`: single orders while the saved mode is ladder, or Auto-Switch
    on Vol is on. It lasts until the cycle closes; the next cycle uses the saved
    mode.
  - Every cycle reset clears it.
- **Configured ladder:** when the last rung fills with no override, the fund
  stays in ladder mode, and the engine places a new ATH-based ladder once budget
  and the cycle-buys cap allow. This already happens today and is unchanged.
- **Rebuild Ladder** works in either saved mode. It sets the override to
  `'ladder'` when the saved mode is not ladder, and clears it otherwise.
- **Cancel Ladder** never writes config. It sets the override to `'reactive'`
  when the saved mode (or Auto-Switch) would otherwise ladder again, and clears
  it otherwise.
- **Effective mode:** an override `'reactive'` gives reactive. An override
  `'ladder'` gives ladder. Otherwise the current rule applies.
- **Fund page:** Open Orders gets an
  `Entry: [Single orders | Ladder]` switch, showing the running mode, with
  "one-off" when an override is set and the saved mode beside it.
  - Choosing **Single orders** runs Cancel Ladder, with the existing
    confirmation, reworded.
  - Choosing **Ladder** opens the Rebuild Ladder panel.
  - Rebuild Ladder and Cancel Ladder remain available.

## Approaches
1. **Per-cycle override in fund state (chosen).** One persisted field, cleared
   at cycle reset. Config stays the saved default.
2. **Flip config.entryMode and remember to restore it.** This is what Cancel
   Ladder does now. It churns config and is the cause of the complaint.

## Left to the builder
- Status payload field names.
- Exact copy.
- Updating tests that pin the old config write.
