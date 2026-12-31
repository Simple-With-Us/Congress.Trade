# 2026-12-30: one large backup dump at a time (CT-2533)

## Summary

The Socratic run (7:30 PM CT) keeps its raw copy until about 9:05 to 9:25 PM.
The Usage Monitor run (8:30 PM CT) added a second raw copy during that time, and
the backup volume reached 92% on Dec 30.  That volume is where `/data/backups`
resolves, `/mnt/fleet-extra/backups` (OPS-1159).

Those two runs now share one dump lock,
`/var/lock/fleet-sqlite-backup-dump.lock`.  The second run waits up to 75
minutes, then runs.  Cron times do not change.  Nothing is deleted that was not
deleted before.

## Files changed

- `scripts/ops/fleet-sqlite-backup.sh`
- `scripts/ops/test-fleet-sqlite-backup.sh`

## Verification

`bash scripts/ops/test-fleet-sqlite-backup.sh`, including the new dump lock
tests.  After install, check the evening log in `/var/log/fleet-backup/` and
`df -h /mnt/fleet-extra/backups`.

## Follow-ups

- Install on the host (root).  Merging does not change the host.  Copy the script
  to `/usr/local/sbin/fleet-sqlite-backup.sh` outside the 6:00, 6:30, 19:30,
  20:00 and 20:30 CT runs.  Check first that the installed file still matches the
  previous version on main, and keep a copy of it.
- This removes the overlap only.  The Socratic dump alone and the 10:20 PM
  Qdrant snapshot each still bring the volume near 90%, so it needs more free
  space.
