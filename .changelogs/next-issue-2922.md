## UpDown
- **Candle gaps are repaired** — when the Coinbase BTC feed goes silent for more than two minutes (a network drop or machine sleep), the shared candle cache now reseeds from Coinbase instead of keeping the hole, so UpDown pauses until fresh history lands and no longer scores indicators or volume surges across the outage.
