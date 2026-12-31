# 2026-12-30: one large backup dump at a time (CT-2533)

The Socratic run (7:30 PM CT) keeps its raw copy until about 9:05 to 9:25 PM.
The Usage Monitor run (8:30 PM CT) added a second raw copy during that time, and
fleet-extra reached 92% on Dec 30.

`scripts/ops/fleet-sqlite-backup.sh` now makes those two runs share one dump
lock.  The second run waits (up to 90 minutes), then runs.  Cron times do not
change.  Nothing is deleted that was not deleted before.

This removes the overlap only.  The Socratic dump alone and the 10:20 PM Qdrant
snapshot each still bring the volume near 90%.

## Install (root, on the host)

Merging does not change the host.  Copy the script to
`/usr/local/sbin/fleet-sqlite-backup.sh` outside the 6:00, 6:30, 19:30, 20:00 and
20:30 CT runs.  Check first that the installed file still matches the previous
version on main, and keep a copy of it.
