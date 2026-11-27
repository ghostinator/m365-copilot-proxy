# Full-history exports and backups (0.11.0)

## Export all matching requests

Unlock **Settings → Operator access** using `m365-proxy operator authorize` on the
host, then return to Requests. Select JSON or CSV beside **Export all matching
history**. The download includes every completed saved request matching the current
time, model, system, application, type, category and exact-UUID filters. Pagination
does not limit it. The older **Export saved page** button still exports just that page.

The export captures a fixed insertion-sequence boundary and filter time when requested.
New arrivals are excluded, even with backdated timestamps. Rows stream in insertion
order through bounded 50-row database reads; the browser downloads directly to disk.
There is no giant server array, browser Blob, long read transaction or OFFSET scan.
Normal request writes continue; this is an append-only database snapshot boundary,
not a copy of the database. Live requests and undated aggregate-only legacy counts
are excluded. Model-test reports are separate from request exports; backups include them.

JSON contains snapshot/count/filter metadata and request records; CSV flattens
diagnostics and includes timelines as quoted JSON cells. CSV quotes cells and
prefixes possible spreadsheet formulas with an apostrophe. Exports include IPs,
application labels and recorded error text. Known credential forms receive another
redaction pass; arbitrary fields, headers and normal conversation content are omitted.
Review exported files before sharing; pattern redaction cannot identify every possible
secret in arbitrary error text.

The operator-authorized POST issues an unpredictable one-use download URL valid
for 60 seconds. It contains no application/operator token, but grants access to that
export until consumed or expired: keep it private. Download paths are excluded from
activity logging, have no-referrer/no-store headers and reject foreign Origins.
At most four pending/active downloads are allowed per process, and a download has
a ten-minute deadline. Reload/restart invalidates unused process-local URLs. Check
the browser download manager for completion; interrupted streams must be requested again.

## Create and verify backups

In **Settings → History backups & recovery**, unlock management, then choose
**Create verified backup**. Backups remain on the proxy host inside the existing
account data directory's `history-backups` folder. Refresh/browse the list in pages
of 20. Select a backup and **Verify & prepare restore** to check it again and show
the host commands. No restore occurs from that button.

Each backup uses SQLite's online backup API, not a copy of the live `.sqlite` file
that might omit its WAL. The dashboard flushes buffered records first. A worker
checks schema 5, integrity, foreign keys and required tables; a manifest records
SHA-256, bytes and request/report counts. Hashing streams the file. Verified files
and manifests are private and are published only after successful creation. The
list displays recorded metadata, not a fresh integrity check on each refresh.
Incomplete/unreadable entries are reported separately.

**Alert monitoring state is separate:** alerts.sqlite (0.13.0) stores alert settings,
incidents and events. History backups/restores do not include or roll back that file.
Combined operational backup remains queued. Version 0.15.0 also uses separate
notifications.sqlite for notification credentials, queue and delivery history;
activity backups do not contain or restore that file.

Backups include requests, diagnostics, timings, application attribution, model-test
reports and rollups. They do **not** include Microsoft credentials, API-key stores,
server settings or browser profiles. They contain saved operational data and should
be treated as private. Use **Download verified backup** in the dashboard to copy a snapshot to your
browser for off-host disaster recovery. When manually copying from the host, preserve the
matching `.json` manifest. SHA-256 detects corruption, not a malicious replacement
of both files; use trusted storage.

Local CLI equivalents:

```sh
m365-proxy history backup
m365-proxy history list
m365-proxy history verify <backup-id>
```

The CLI captures committed database rows. Recent process-buffered records may
still be pending. Manual backups are kept until you remove them. See
[scheduled backup retention](#scheduled-backups-0200) for separate cleanup rules.
Monitor disk use and leave room for snapshots and a staged restore. Very large
databases may exceed the 30-second verification deadline.

## Restore deliberately, while stopped

Restoring replaces history, including newer records. Preview first; only apply the
selected backup after reviewing the counts and confirming its exact ID:

```sh
m365-proxy stop
m365-proxy history restore <backup-id>
m365-proxy history restore <backup-id> --apply --confirm <backup-id>
m365-proxy serve
```

Preview verifies checksum/integrity without replacing anything. Apply refuses a
recorded running instance, acquires maintenance/backup locks, stages and rechecks
the selected database, then creates a verified safety backup of the current history.
It checkpoints the current WAL before replacing the database. Account sign-in,
application keys and settings are preserved. Use the returned safety-backup ID to
restore the newer history if needed. Stop all other programs accessing this database
as well; this interlock manages this proxy's CLI instance, not arbitrary external tools.

Startup refuses a history-maintenance lock. If a process or machine crashes during
restore, preserve the lock/staged/current files and inspect the verified safety
backup before recovering; do not simply remove the lock and start serving. A stale
instance record also blocks restore until inspected. A corrupt or busy current
database is refused so uncheckpointed data is not silently discarded: preserve the
original database and its WAL/SHM files for offline investigation before recovery.
This feature is history recovery, not an account-state backup or managed-version rollback.


## Screenshots

Synthetic, isolated preview. No production credentials, history or restores.

![Verified backup and restore preview](images/dashboard-history-backups.jpg)

![Full-history export](images/dashboard-history-export.jpg)


## Download a verified backup (0.19.0)

Sign in to administrator management, open Settings → History backups & recovery,
refresh the list and select a snapshot. **Download verified backup** checks its
manifest checksum, schema, integrity and foreign keys, then hashes the opened file
again before issuing a one-use URL. The browser downloads a `.sqlite` file and the
dashboard shows its SHA-256. Click **Save matching verification manifest** too.
Keep both `<backup-id>.sqlite` and `<backup-id>.json` with their original names;
the existing CLI verification/restore needs this pair in `history-backups`.
Check your browser downloads for completion. On Windows,
compare it with `Get-FileHash -Algorithm SHA256 -LiteralPath <downloaded-file>`.

The URL expires after 60 seconds, accepts only GET, rejects a foreign Origin, and
is never an application/admin key or filesystem path. At most four backup downloads
can be preparing, pending or active. Transfer uses a verified file descriptor and
64 KiB streaming, with cancellation and a ten-minute limit; no whole-file buffering
on the server. Pending descriptors close on expiry. The managed source snapshot is
left intact by the download.

Downloads contain activity only, including saved client IPs, labels, diagnostic
records, timings, rollups and model reports. They exclude account secrets, API keys,
administrator credentials/sessions, server configuration, alerts and notification
state. They are not encrypted archives. Review before sharing. Restoring remains an
explicit stopped-host action; downloading never restores anything. Encrypted and combined operational-state backups remain planned.


## Scheduled backups (0.20.0)

Sign in to administrator management, then open Settings → Scheduled history backups.
Choose every hour, 6/12/24 hours or 7 days, check Enable and save. Scheduling is off
by default. Saving does not create a backup immediately: the first attempt is due
one full interval later. An unchanged save preserves the current due time; an actual
setting change starts a new interval. Manual backup creation does not change it.

A background worker checks every 30 seconds while the proxy is running. It flushes
pending activity, then uses the same online SQLite snapshot, checksum and integrity
verification as manual backups. It creates no model/chat request and sends nothing
off-host. After downtime it performs at most one overdue attempt, then schedules
the next attempt a full interval after completion. It does not replay every missed
interval. Failed attempts are recorded with a fixed diagnostic and wait until the
next interval; there is no rapid retry loop. Refresh run history to inspect paged
success, failure or interruption records and the corresponding backup ID.

Private backup-schedule.sqlite stores settings, due time, claims and unlimited run
history (schema 1). Public status exposes aggregate scheduling state, not backup
IDs. It is created only after explicit configuration. Activity-only backups and
restores exclude this database and do not roll back the schedule. Only the activity
snapshot and matching manifest can be downloaded through the existing controls.

Disabling scheduling stops future attempts; an in-progress copy may finish. Normal
shutdown attempts to drain its active scheduled run within the server’s graceful
shutdown timeout; expiry of that timeout can interrupt the copy. Dashboard restart also waits for backup
operations, including the existing manual backup lock, and cancels after two minutes
if still busy. Forced process termination can leave a partial snapshot/backup lock.
A 15-minute renewable schedule lease fences competing schedulers and marks abandoned
runs interrupted after expiry; it never deletes a backup, partial file or stale
backup/maintenance lock automatically. Inspect the host inventory/locks after a crash
before recovery. A completed copy whose result could not be committed may appear in
the backup inventory even when its schedule run is marked interrupted.

After a successful scheduled run, the proxy keeps the newest `M365_BACKUP_KEEP`
scheduled snapshots (default seven). This setting covers scheduled snapshots
only. Manual backups and event data are kept indefinitely. Request history is
also kept indefinitely unless `M365_REQUEST_RETENTION_DAYS` is set. It removes
per-request rows older than that many days and preserves hourly and lifetime totals.
Monitor disk usage and copy verified snapshots and their manifests to trusted
off-host storage as needed.

## Cutover and rollback coverage

Account migration leaves the v5 activity database in place and creates a
verified SQLite history backup if the database exists. The separate private
`account-migration-backup` contains a checksum manifest, any saved server
configuration, the original Microsoft cache, application-key records, client
profiles and model routes. Protect that directory as credential-bearing data.
The manifest refers to the verified history archive by ID. Retain both through
the rollback window.

History archives and dashboard exports cover activity data. The original
browser profile and login secrets stay in their existing private state. The
gateway's private workers receive an MSAL cache and identity binding per
account. Gateway conversations gain a local serving-account attribute while
previous rows remain **Legacy / unassigned** and v5 archives remain readable.
Migration rollback verifies the snapshot, the original routing policy and
that attributed activity belongs to the original account before switching modes. It retains later history, keys and
revocations, worker state, and routing records. Once a second account has
served activity, use gateway recovery to keep that account's history scoped.
