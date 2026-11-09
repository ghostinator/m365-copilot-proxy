# Staying in sync with upstream

This repository is a fork of `cramt/m365-copilot-proxy`. Git remotes: `origin` = upstream, `fork` = this repository.

```bash
git fetch origin
git rev-list --left-right --count origin/main...main   # "<behind> <ahead>"
git log --oneline main..origin/main                    # upstream commits you do not have
```

## Merging
1. Work on a branch: `git switch -c sync/upstream-YYYY-MM-DD`.
2. `git merge origin/main` (or rebase if you keep a linear history).
3. Expect conflicts mostly in `packages/proxy-lib/src/handler.ts`, `packages/core/src/session.ts`, `packages/core/src/tools.ts` / `fenced.ts`, `packages/proxy/bin/*` and `README.md`: these are the files both sides change.
4. Verify: `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck` (0 errors), `pnpm exec vitest run`.
5. Do not run live probes or `scripts/` research harnesses as part of a sync; they use licence quota.

## What to send upstream
Small, generic fixes without fork-only dependencies are good candidates: `$schema` stripping for chat/responses tool schemas, session matching on acknowledged history, the automated-login cool-down, log redaction, and env-flag parsing. Keep fork-only subsystems (dashboard, activity database, backups, notifications, Windows service) in their own files so they merge cleanly.

## Versions
Package versions in `packages/*/package.json` must equal the release tag (`publish.yml` enforces this). Update `flake.nix` `version` when bumping.
