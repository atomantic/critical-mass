## Gateway health
- `GET /api/health` now counts a running regime fund as required, so an unreachable, timing-out or safe-mode regime engine reports `degraded` (or `critical`) instead of `ok`. Stopped regime funds are still shown and are not treated as outages.
