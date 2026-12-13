## Fixed

- **Fees paid in the traded asset stay in that asset** — when Crypto.com or Gemini charges a fill's fee in the coin you are buying or selling (for example BTC on a BTC pair), the fee is now recorded in that coin instead of being converted to dollars. Cost basis no longer gains dollars you never paid, and the position's tracked coin quantity and reserves now drop by the fee, so they match what the exchange actually holds. Fees charged in a third currency such as CRO are still converted to dollars. Fills already recorded are not changed.
