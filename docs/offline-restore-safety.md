# Offline restore (native PM2)

`npm run restore:offline -- <archive>` (`scripts/offline-restore.js`,
`src/offline-restore.js`) applies a backup archive exactly once with every
writer down. The dashboard's live restore (`src/restore-coordinator.js`) is
unchanged and remains the only path for Docker and `npm run dev`.

## Sequence

1. Stage and validate the archive with `stageRestore(..., { stopRestoredFunds: true })`.
   A refusal stops nothing.
2. Stop the gateway, then the engines (`createStack().stopAll()` in
   `scripts/pm2-stack.js`). PM2 must confirm every registration stayed stopped.
3. Reserve the data directory (`reserveForOfflineMaintenance`). Reservation
   fails while any `.maintenance-fence-writer-*` registration exists; every
   participating start (gateway, engines, `npm start`, mutating CLI, bundled
   writers) refuses while it is held. PM2 is checked again under the
   reservation.
4. Publish a recovery archive with `createBackup()`. Failure aborts with no
   destination change.
5. `applyStaged` under the existing rollback journal. `stopRestoredFunds`
   removes each restored fund's `regime-engine-running.json` in the same
   transaction, so no restart resumes trading from restored state.
6. Release the reservation and run `npm start` if the stack was running.

## Supported boundary

The supported topology is the native PM2 stack started by `npm start` from
this checkout. Cold start enables writer registration
(`.maintenance-fence-evidence`) only after PM2 confirms the whole stack is
stopped, so every process it launches registers for its lifetime. Offline
restore refuses when registration is not enabled, inside a container
(`/.dockerenv`), or while any registration remains.

A writer started before the first `npm start` enabled registration has no
marker, so the operator finishes running commands before that start (README).
All three modes refuse inside a container.

Unsupported during an offline restore: Docker (its bootstrap writes before Node
entry points start), `npm run dev`, a second checkout or PM2 daemon, and
ad-hoc tools pointed at the same `CRITICAL_MASS_DATA_DIR`. This is a
single-operator system. Proving that no uncooperative process can write the
root would need a dedicated OS account owning the data directory. That is
deliberately out of scope (issue #2408).

## Crash recovery

Restore, `--recover` and `--clear-stale-writers` each hold an identity lock
(`.maintenance-fence-operator`) for their whole run. It is reclaimed only on
ESRCH for its recorded PID, so recovery can never retire a reservation whose
restore is still running. A live or reused PID keeps the lock held. If
it persists with no command running, remove it by hand.

- **Killed before the reservation:** nothing changed. Stage directories
  are swept at the next boot.
- **Killed while reserved:** the id is printed as soon as the reservation is
  taken, and a retry prints it again. The reservation, which holds an owner record
  (`owner.json` with a random id), stays. Every participating start refuses
  before reading state, so a mixed generation never loads. A retry refuses,
  and so does the boot guard. `--recover <id>` requires the matching id, a
  PM2-confirmed stopped stack and no registrations. It then runs
  `recoverIncompleteRestore`, which rolls back an applying journal or
  finishes a committed one's cleanup, and releases the reservation. The
  journal never applies an archive.
- **Stale registrations** (forced kill): `--clear-stale-writers` removes
  them only while PM2 confirms the stack stopped, on explicit operator
  request, and only for markers whose PID reports ESRCH. That is the same
  proof of death `src/file-lock.js` uses. A live, reused or unparseable PID
  keeps its marker, and a marker's age never counts. It holds a
  reservation (or the abandoned one) throughout, so a writer starting
  meanwhile refuses instead of losing its marker.
- **Release** renames the reservation aside with its owner record intact
  before removing it, so an interrupted release never leaves an active
  reservation without a recoverable id.

Registrations and reservations are restore bookkeeping and never enter
archives or restore destinations.

## Testing

`tests/offline-restore.test.js` runs the whole sequence on disposable installs
with real archives and a PM2 stub. It covers a registered writer refusing,
new writers refused while reserved, a failed stop, relaunch and recovery
archive, a real process SIGKILLed mid-apply, retry refusal, recovery by id,
and restored funds left stopped.
