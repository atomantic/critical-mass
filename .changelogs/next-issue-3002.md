## Fixed

- **A hung engine is noticed and reconnected** — the gateway now treats an engine that stops answering its heartbeat for about 30 seconds as down and reconnects, instead of showing it as connected indefinitely. A connection attempt that stalls mid-handshake is abandoned after 10 seconds and retried.
- **Large engine replies no longer drop the engine connection** — a big reply (for example multi-year fill history or chart data), or a reply that arrives while live updates are queued, no longer disconnects the gateway from that exchange's engine and fails every other request in flight. A reply too large to send fails only its own request with a clear error.
