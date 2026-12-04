## API cleanup
- Removed the unused `POST /api/:exchange/regime/pause`, `POST /api/sentinel/start`, `POST /api/sentinel/stop` and `GET /api/providers/active` routes, along with the unreachable PAUSED health mode. Toggle Sentinel with `PUT /api/sentinel/config`.
- Moved the gateway restart from `POST /api/updown/restart` to `POST /api/gateway/restart`; the Restart gateway button uses the new path, and any personal script must switch.
