# Feature history

Per-release feature notes that used to follow the README's License section. They describe behaviour at the version noted; `README.md` and the topic docs are authoritative for current behaviour.

### Dashboard analytics

Overview now includes filtered chat performance charts and exact response p50/p95.
Expand recent or saved requests to inspect timing, retries, fallback routes and
persisted phase timelines. Models includes paged test history, evidence and
per-check sample summaries, with previous-result comparisons. Tests remain
manually requested. Missing historical timings are labeled unknown.
**Models → Observed model reliability** compares application chat outcomes by requested/served route, with previous-period rates, sample counts, latency and time intervals. It uses saved traffic and sends no model probes.

**Opt-in alerts** monitor sustained chat failures, throttling, sign-in recovery and history-storage problems in the background. Enable them with operator access in Settings; inspect and acknowledge incidents in Errors. No external notification destination or model probe is enabled automatically.

**Storage planning and optional metrics:** Overview estimates activity growth from observed volume and logical SQLite density, shows shared filesystem capacity, and counts activity/operations databases, backups and logs. Settings offers an optional sustained low-free-space threshold (MiB; 0 = off), routed through storage alerts. An opt-in Prometheus endpoint exposes fixed operational labels without client or application identities. See [observability setup and limitations](observability.md). Retention stays unlimited.

See the [dashboard guide](dashboard.md) and [feature roadmap](roadmap.md).

New analytics views use synthetic documentation data, not live model evaluations:

![Chat performance charts](images/dashboard-performance.jpg)
![Request timeline inspector](images/dashboard-request-inspector.jpg)
![Model check history](images/dashboard-check-history.jpg)

### Application keys and one request list (0.9.0)

Create separate optional keys with `m365-proxy keys create "Application name"`.
Labels appear in Requests and Clients, so applications sharing an IP remain
distinguishable. Tokens are shown once; only digests are kept privately. Explicit
required mode, revocation and renaming apply without restarting. See the
[application-key guide](api-keys.md).

Requests now combines live queue activity and persistent history in one scrollable
list, with 20/50/100 saved rows per page and full-history type/application filters.

Named-key settings (synthetic documentation data):

![Application API keys and optional access mode](images/dashboard-application-keys.jpg)

<!-- Screenshot placeholder: Models > Observed model reliability, with Last 7 days
selected. Capture the requested-to-served route table (including sample counts,
previous-period rates and latency), success-rate chart and expanded interval data.
Use synthetic/demo data; keep operator grants and application tokens out of view. -->

> thresholds visible, then Errors → Alert center showing a synthetic active
> incident, acknowledgement and recovery events. Keep operator/application tokens
> out of view. Also capture Models → Observed model reliability with a rolling
> time range, requested/served routes, sample counts and expanded chart intervals.

Settings → **Notification delivery** now supports multiple named SMTP, Postal, SendGrid, ntfy and generic/Slack/Teams webhook destinations, preview, explicit tests and a durable bounded-retry queue. Saves are disabled; no production destination is configured by this release. See [setup, privacy and delivery guarantees](notification-delivery.md). Postal and SendGrid direct APIs support private provider credentials and acceptance checks.

Administrator password sign-in supports remote management after one-time setup.
See [operator setup and recovery](dashboard-operations.md#administrator-password-0180).
Portable Windows archives include `m365-proxy.cmd`; no developer environment is required.

Settings now highlights **Add a notification destination** at the top, with a
separate creation form before saved-destination controls. **History backups &
recovery** can download a selected verified SQLite snapshot directly to your browser.
See [backup download scope](history-management.md#download-a-verified-backup-0190).

Settings → **Scheduled history backups** supports opt-in hourly, 6/12/24-hour or
weekly verified snapshots with persistent run history. One overdue run catches up
after downtime; backups are never deleted automatically. See [scheduling](history-management.md#scheduled-backups-0200).

**Per-model alerts (0.22.0):** Settings → Opt-in alerts can monitor up to ten requested
model IDs with independent failure/throttling thresholds. Incidents identify the model,
persist across restarts, and use existing destination routing. Low traffic is unknown,
not recovery; no model tests run automatically. Existing configurations have no model
rules. See [setup, scope and migration details](dashboard-operations.md#per-model-alert-rules-0220).

> alerts with an example row; capture Errors → Alert center with model-scoped incidents.
> Use synthetic data and omit credentials.

**Measured storage history (0.23.0):** Overview charts hourly activity/operations,
backup and log file sizes with selectable ranges and a measurement table. Samples
persist indefinitely and collect with the dashboard closed. Partial scans and gaps
are explicit; older sizes cannot be reconstructed. See [storage history details](observability.md#measured-storage-history-0230).

> after at least two complete readings, with the range selector, legend, measured change
> and expanded measurement table. Use synthetic data if sharing publicly.
