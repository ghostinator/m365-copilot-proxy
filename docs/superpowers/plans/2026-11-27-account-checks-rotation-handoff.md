# Account checks, rotation, and conversation handoff

Implementation of [the approved design](../specs/2026-11-27-account-checks-rotation-handoff-design.md).

1. Add local per-worker checks and route coverage in Accounts. Add an operator-only, confirmed model check using the configured application and a specific account or all eligible accounts in order. Use gateway admission and request history, report individual results and stop on a dispatched 429.
2. Add optional application strategy to the existing routing preview and apply flow. Keep the cursor per app and model in memory and advance it after a new durable assignment. Test priority defaults, cursor stability, unavailable routes, pinned conversations and process restart.
3. Use verified worker tenant evidence for a reviewed, plain-text continuation package. Preview the exact text, then recheck the selected application, tenant, account, model and credit status when reserving the new conversation. Bind the package to the approved opener and test all three client endpoints. Keep text out of proxy storage.
4. Exercise the dashboard and gateway with synthetic accounts. Run build, type checks, unit tests and staged service checks. A live Microsoft model probe requires separate approval for that run.
