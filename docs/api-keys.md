# Named application API keys

Use separate keys to distinguish applications even when they share a host/IP.
Each accepted key provides a stable application ID and a human-readable label.
Incoming authentication stays optional by default; adding a key does not require
other clients to use one.

## Create and use

On the proxy host, using its existing account/data directory:

```sh
m365-proxy keys create "Production application"
m365-proxy keys create "Development application"
m365-proxy keys create "Agent automation"
```

Each command prints a new random token **once**, plus its ID/label. Copy that token
into the corresponding client's API-key field. Clients send
`Authorization: Bearer <token>` to the normal proxy base URL. Keep the Microsoft
sign-in separate: these keys identify callers of this proxy, not Microsoft accounts.
Clients using different keys also retain separate caller identities for conversation reuse.

The private `proxy-api-keys.json` file stores only SHA-256 digests, IDs, labels,
creation/revocation timestamps and the explicit required-mode flag. Tokens have
32 random bytes of entropy. List/status responses omit digests and raw tokens; authorized creation displays its new token once.
If a token is lost, create a replacement and revoke the old ID.

## Manage

```sh
m365-proxy keys list
m365-proxy keys rename <id> "New application label"
m365-proxy keys revoke <id>
m365-proxy keys mode required
m365-proxy keys mode optional
```

Changes apply to subsequent requests without restart. Revocation does not cancel
an existing chat. Renaming affects new request labels; historical labels remain
unchanged. A local file lock serializes CLI and dashboard mutations; concurrent updates fail
without overwriting another writer. Repair a leftover lock only after confirming
no key-management process is running. Invalid key configuration fails closed.

Optional mode accepts keyless traffic and unknown placeholder tokens as
unattributed, matching existing keyless clients. Revoking a key in optional mode
removes its attribution; it cannot prevent callers from using keyless access.
Use required mode if you want revoked/unknown tokens rejected. Required mode
cannot be enabled before a usable named or legacy key exists.

The existing `server.json` `apiKey` / `M365_API_KEY` remains valid and still makes
incoming keys required. Named keys are accepted alongside it. Removing required
mode for named keys does not disable a configured legacy key. No production keys
are created automatically. Up to 1,000 key records, including revoked keys, are
supported; request history still has unlimited retention.

## Dashboard and storage

Settings lists key metadata and offers create/rename/revoke controls after a
administrator password sign-in. First-time setup/recovery uses a host grant from
`.\m365-proxy.cmd operator authorize` in the portable release folder. See [dashboard management](dashboard-operations.md)
for expiry, origin checks and one-time token display. CLI management remains
available. There is no unauthenticated remote key-management
endpoint. These keys identify applications; they do not implement tenant-specific
permissions or restrict access to an individual application's dashboard records.

Requests shows key labels in the merged list and inspector, and can filter saved
and live requests by key. Clients shows key/model/route usage and system counts.
Records without a recognized key, including older rows, remain unattributed.
An app identity indicates which configured credential was used, not proof of the
physical machine or program. Shared keys combine usage.

Schema 5 normalizes `(key ID, historical label)` into `request_applications`; each
request stores a small integer reference instead of repeating the key ID/label.
The key digest never enters SQLite. Additive upgrades preserve earlier request
IDs, reports, timings and rollups. Back up the database before upgrading; older
binaries reject schema 5, so rollback may also require the pre-upgrade database.

## Read the dashboard from trusted peers

In the proxy data directory's private `server.json`, set `dashboardReadIps`
to an array of exact peer IP addresses and restart the proxy. Here is a sample configuration.

```json
{"dashboardReadIps":["100.100.100.10","fd7a:115c:a1e0::10"]}
```

Set `M365_DASHBOARD_READ_IPS` to a comma-separated list to override the file.
Use an empty override or an empty array to disable the allowlist. CIDR
ranges, wildcards, hostnames, ports and IPv6 zone identifiers are invalid.
IPv4-mapped IPv6 peers match their IPv4 address. Configure the client address
seen by the proxy's socket. Forwarding headers are ignored when matching peers,
so allowlist an intermediary only if every caller reaching it is trusted.

Listed clients can load the dashboard's GET status, model info, storage history
and passive local checks without entering a key. Status includes operational
history and application key labels. Use the proxy's IP in the dashboard URL
or configure its name in `M365_ALLOWED_HOSTS`. Normal bind and origin checks
still apply. Key requirements for other reads, including the API model list
and the metrics endpoint, follow the ordinary endpoint policy.

Clients at a listed address need a valid application key for API writes,
chats, model capability checks and operator commands even in optional-key mode.
In the dashboard, connect the key under **Settings → Connection** first, then
sign in under **Operator access** to manage the proxy or reload model routes.

## Guided pi/OpenClaw setup

Set an environment variable to the token you saved, then select its variable name:

```sh
m365-proxy client setup pi --api-key-env M365_APPLICATION_KEY
m365-proxy client setup openclaw --api-key-env M365_APPLICATION_KEY
```

The variable must be nonempty. Setup writes the chosen key to the client's private
configuration without printing it; `--dry-run` and `--replace` retain their existing
behavior. In required mode, setup refuses to write an unusable keyless configuration
if no key was supplied. `client info` and `doctor` report named-key required mode
correctly; they do not reveal any token. The token cannot be recovered from its ID
or stored digest.

## Keys in opt-in account gateway mode

Gateway completions and model listing require an application key. A previously
keyless installation needs a named key and updated clients before migration.
Existing active named keys and a legacy configured API key retain their IDs
and credentials. Migration pins their initial rules to the original account,
and preserves active named-key default model presets. Model listing reflects the
key's permitted models. Configure newly created keys under **Settings →
Account routing** before using them for completions. Set gateway application
defaults in the same panel.

An application key authorizes its own status and model usage. Shared diagnostics
and administrative commands require operator access. Dashboard IP allowlist
entries still require an application key for actions. Full-history continuations
from before migration can resume on the original account while the migrated key
remains exclusively pinned there. Granting that key access to another account permanently ends the migration exception.


### All-account dashboard access for trusted peers

In gateway mode, use `dashboardFullReadIps` in the private `server.json` to grant
specific socket peer IPs read-only access to account and application activity,
saved request metadata, the model catalog and per-account usage. The existing
`dashboardReadIps` setting continues to give aggregate totals in gateway mode.
The lists accept exact addresses and ignore forwarded headers. Connecting a
valid application key from a full-read peer keeps the all-account view.
Dashboard changes from those peers require a valid application key and operator
sign-in where applicable. Model requests still require an application key.
Restart after editing either list.
