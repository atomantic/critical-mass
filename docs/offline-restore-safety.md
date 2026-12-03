# Offline restore boundary (not yet available)

Critical Mass still uses the existing coordinated live restore. These writer
registrations are groundwork, not a command to perform an offline restore.

The gateway, native exchange engines, mutating DCA CLI, PM2 start wrapper, and
bundled repair/backfill writers register against the canonical data directory.
A reserved directory refuses these starts before they can load or change
accounting state. Registrations and reservations are not archive contents.

An empty registry is **not** enough to restore a real installation. Older
binaries, another checkout running older code, Docker volume preparation, and
external tools do not necessarily participate. Native PM2 status covers only
one PM2 daemon, and port availability is insufficient: the application can
write before opening a port. Offline restore must remain disabled until the
deployment can establish exclusive authority over the data root and verify
it is running only participating writers. Arbitrary scripts targeting a custom
path into that root remain outside the managed contract.

A clean process exit removes its own writer marker. A crash or forced kill
may leave a marker even though the process is gone. Its PID is diagnostic
only and may have been reused or come from another namespace. Do not purge
these directories based on age or an empty process listing. A future managed
recovery flow must prove those owners are stopped before clearing them. The
existing restore journal is still only for completing cleanup or rolling back
an interrupted apply, never a queue for applying a pending archive.

## Testing writer coverage

In a disposable data directory, create the empty
`.maintenance-fence-evidence` directory **before** launching the participating
processes. Their `.maintenance-fence-writer-*` entries show which PIDs
registered; stop those processes normally to observe the entries disappear.
Do not enable evidence mid-run and interpret the result as a full census.
This opt-in is only for diagnostics and does not enable an apply command.
An ordinary installation does not record writer markers.
