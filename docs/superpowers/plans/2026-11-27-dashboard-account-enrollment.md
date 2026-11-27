# Dashboard Account Enrollment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Start a Microsoft account enrollment from the Accounts page, then offer a scoped shortcut to send new chats to that account.

**Architecture:** An operator command starts a Windows enrollment job. A fixed interactive task runs the existing account worker using isolated staging and publishes the private binding after Microsoft sign-in. The activation shortcut derives a server-side policy preview and applies it through the existing revision and digest checks.

**Tech stack:** Node 24, TypeScript, Nitro, PowerShell Task Scheduler, existing Playwright enrollment and Vitest.

**Spec:** [Dashboard account enrollment](../specs/2026-11-27-dashboard-account-enrollment-design.md)

## Constraints

- Windows interactive helper runs under one locally configured account at limited run level. Dashboard requests never choose a process path or OS principal.
- Enrollment and activation require an application key and operator credentials. Account secrets and raw helper output stay on the host.
- Keep the existing service running. The new account begins unrouted, and the shortcut affects one selected key.
- Preserve current account bindings, pinned gateway conversations, model restrictions, and other keys' effective grants.

## Review focus

- A missing interactive session produces an actionable result and no permanent pending job.
- Expiration, parallel requests, cancellation and invalid account IDs cannot publish new bindings.
- An existing or duplicate Microsoft identity cannot be attached through another account ID.
- Activation cannot broaden a second application's permissions or a selected key's explicit model denial.
- Stale previews, invalid application authentication, and duplicate button actions cannot publish a policy change.

## Task 1. Windows helper and enrollment jobs

**Files:** packages/proxy/bin/account-enrollment.mjs, packages/proxy/windows/AccountEnrollment.ps1, scripts/test-dashboard-enrollment.mjs.

**Interface:** The launcher creates a controller with status and start methods. Status returns a small public state. Start accepts a validated account ID. Host CLI installs the fixed Windows task using the configured proxy data root.

- [ ] Add offline cases for single-job admission, expired reservations, invalid or duplicate accounts, and atomic successful publication.
- [ ] Implement the host controller and Windows task with fixed file inputs, bounded state, isolated account staging, and private error handling.
- [ ] Rehearse the interactive task mechanism with a fixture, without sending Microsoft requests.

## Task 2. Scoped routing shortcut

**Files:** packages/proxy-lib/src/account-routing-onboarding.ts and its test, packages/proxy-lib/src/dashboard-account-routing.ts.

**Interface:** A pure policy transformation takes the current policy, the selected key, and the verified new local account. A dashboard quick-preview command returns the candidate public policy, current revision, signed digest, eligible models, and legacy-compatibility effect. The existing apply endpoint consumes the preview.

- [ ] Test the effective order, denied models, default inheritance, other-key isolation, and migrated-key impact.
- [ ] Build and validate the candidate using the existing account binding and policy store.
- [ ] Exercise stale and modified previews and prove the current worker remains eligible while the new one starts.

## Task 3. Dashboard and installed runtime

**Files:** packages/proxy-lib/src/dashboard-account-routing-ui.ts, dashboard-ui.ts, operator-actions.ts, account-gateway.ts and related tests, packages/proxy/bin/cli.mjs, docs/windows-service.md.

- [ ] Expose application-key and operator protected enrollment start and status endpoints through the current operator action dispatcher.
- [ ] Add the Accounts page, enrollment progress and quick routing preview. Keep manual policy editing and read-only dashboard access.
- [ ] Wire Windows helper installation in the launcher. Document one-time setup and the VM sign-in handoff.
- [ ] Run typecheck, unit tests, installed-runtime integration tests and the Chromium workflow before a production deployment.
