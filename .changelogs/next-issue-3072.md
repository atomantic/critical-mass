## Fixed

- **Sentinel AI classification reports its failures** — when the configured AI provider rejects a request, the failure is logged once per poll with the HTTP status, and the Sentinel status now carries the last error and last success time. Previously a rejected request left every alert at the unclassified "unknown" category with no trace.
- **Sentinel falls back to a provider that can authenticate** — when the active AI provider is not an API provider, Sentinel now prefers an enabled provider that has a key (or a local server such as Ollama or LM Studio) instead of the first enabled one, which could be a keyless remote endpoint.
- **Old Sentinel alerts no longer keep the banner lit** — only alerts detected in the last 48 hours count toward the global alert banner and Sentinel's active totals. Older alerts stay in the list until you dismiss them.
- **Default keyword severities** — "FOMC statement" now defaults to critical, and "rate hike" and "rate cut" default to warning, so commentary on rate moves no longer raises critical alerts. Keyword lists you have already saved are unchanged.
