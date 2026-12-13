## Fixed

- **Switching exchanges on the Logs page no longer shows a stale "Logs Flushed" toast** — after flushing one exchange's logs, moving to another exchange no longer re-announces the previous flush for the new one. Flush no longer starts while the live connection is down, so the button cannot get stuck on "Flushing...".
- **Buy fills without a recorded fill time show a blank duration** — they no longer display `0s` in Filled Orders.
- **Open Orders Roll-Up stays hidden for partially filled targets while searching** — filtering by order ID no longer exposes Roll-Up on a body whose take-profit is partially filled.
- **UpDown Perp Long position tracker keeps what you are typing after Clear** — clicking Clear and entering a new position right away is no longer wiped when the status refresh arrives.
- **Charts stay well-formed on very narrow or shrinking layouts** — chart widths never go negative below the margin size, and a keyboard-focused chart tooltip stays in range when the sample count shrinks.
