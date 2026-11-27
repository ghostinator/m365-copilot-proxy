# Dashboard account enrollment

## Workflow

The Accounts page lists enrolled accounts and their readiness. An operator
connects an application API key, unlocks management, enters a new account ID and
chooses **Enroll account**. The dashboard reports whether the Windows helper
has started and when Microsoft sign-in has finished. The operator completes sign-in
and MFA in the Microsoft window on the VM. A successful enrollment creates a
private account binding and leaves the account unrouted until it is enabled.

A newly enrolled account offers **Enable and route traffic**. The operator
selects one existing application key. The dashboard previews the models this
action will route, which account will be tried first, and the existing fallback
order. Applying the preview enables the account and updates the selected
application's rules in one policy revision. The current service continues
serving requests during enrollment and readiness checks.

## Windows sign-in

Reuse the existing enrollment worker and its Microsoft sign-in flow. A one-time
host setup registers a fixed on-demand helper under the interactive Windows
user selected on the VM. The boot service invokes this task for an authenticated
dashboard request. The task runs as that signed-in user. If their session or
helper is unavailable, the dashboard reports the required host action.

The dashboard sends a validated, unused account ID to the helper through private
host state. The job is bound to one request, expires, and cannot select an
executable, Windows user, or command. Only one interactive enrollment runs at
a time. The helper stages the new account privately and publishes the binding
after sign-in verification. Existing account IDs and bindings remain protected,
including against reuse of a previously configured ID and duplicate Microsoft
principals. Browser credentials, tokens, and detailed sign-in logs stay on the host.

The tested Microsoft client app uses a native redirect captured by the
enrollment browser. A normal dashboard popup cannot receive that redirect.
The existing device-code attempt also failed during redemption. Finish sign-in
on the VM using the existing flow.

## Routing shortcut

Use the selected key's existing effective account order and the current model
eligibility policy. Add the new account at the front of that key's order and
add it to the eligible account list for models the key can already route. Keep
explicitly denied and out-of-scope models denied. The gateway default and other
keys' effective grants stay the same. The preview calls these models configured
routes because tenant entitlements require upstream evidence.

Validate the current application key, enrolled identity, and routing revision
again on apply. Reuse the existing signed preview and atomic policy update.
The original account stays eligible behind the new account. New conversations
use the new account once it is ready and eligible. Established gateway
assignments keep their pinned account as long as it is still allowed. If this
is a migrated key, expanding its account scope permanently ends its special
fallback for older conversations with no recorded gateway assignment. The
preview calls out that effect before apply.

## Verification

Use an isolated Windows scheduled-task fixture and offline workers to cover an
unavailable desktop, concurrent enrollment, expired jobs, wrong or duplicate
Microsoft identities, a canceled sign-in, and private state publication.
Verify a scoped preview and atomic apply, unchanged routes for other keys,
preference once ready, original-account fallback before dispatch, and
preserved assignment for established gateway conversations. Exercise the
Accounts page in Chromium. Validate a real sign-in separately with the account
owner in the Microsoft window.
