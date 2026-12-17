# Buy-fill booking

`handleOrderFill` (`src/regime/regime-fill-handler.js`) serializes each exchange order
before the buy path (`src/regime/regime-buy-booking.js`) runs. `resolveBuyBookingBatch`
selects unbooked rows, bounds recovery against known body tranches and consumption,
and registers the existing WS/poll dedup key.
It returns either the batch and its trade IDs or one of four skip reasons.
Terminal `settled` and `recommit` skips retire the tracked entry and acknowledge
the executor; `no-fills` and `duplicate` skips return without acknowledgement.
A terminal order with no discoverable fills still throws an incomplete-fill error.

`prepareBuyBodyBooking` captures the batch summary, prior order ownership,
merge candidate and once-only accounting closure before merge cancellation.
`commitBuyIntoBody` owns body creation/merging and the shared TP/notification
sequence. No await separates body ownership, annotation and accounting commit.
The live cycle is read at accounting commit, after any merge-cancel await.
Right after the accounting commit, still with no await, the shared step shrinks or
removes the tracked entry and saves the fund state, then the ledger, so the body is
on disk before its TP is dispatched. The TP's placement intent names the body id; a
kill during the placement then restarts with the body that intent belongs to. State
goes first: annotated ledger rows whose body was never saved would read as settled.
A kill between the two leaves unannotated rows a live body owns, and
`boundRecoveredBuyRows` withholds those on replay, whether or not the replay
ingested anything new.
The shared step invokes synchronous finalization after log/emit, so the final
save and acknowledgement complete before its promise resolves.

The existing synchronous prefixes deliberately differ:

- Merge: replace body, annotate rows, check promotions, sync aggregate state,
  commit accounting, save, place TP with retry, repair stale TP size, log and emit.
- New body: push body, sync aggregate state, annotate rows, commit accounting,
  save, place TP, warn if placement returns false, log and emit.

A rejected TP leaves the body, row annotations and accounting committed.
Replaying that buy cannot create a second body or increment the order count;
reconciliation repairs the missing TP. `tests/buy-booking-tp-rejection.test.js`
pins this behavior through `engine._test.handleOrderFill`. The existing
buy-merge cancellation ordering tests remain unchanged.
