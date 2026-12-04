## UpDown
- Retired the offline scorecard backfill replay, which could no longer read the current candle cache. Live scorecard journal writes no longer take a cross-process lock, so each prediction and outcome is written with fewer disk operations; writes stay in order and a price source switch still archives the whole scorecard.
