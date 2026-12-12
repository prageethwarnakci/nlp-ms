## Why

CI's `integration-test` matrix failed today (2026-07-27) with the same
underlying root cause across four jobs (`base-group-1`, `intent-edge-cases`,
`intent-resolution`, `audit-trail-e2e`), and the fix (switching CI's AI
provider from `copilot` to `deepseek`) required a real code change to
`.github/workflows/ci.yml` and `scripts/sync-ci-secrets.sh` that isn't
documented anywhere. `CLAUDE.md` already has one troubleshooting entry for a
related-but-distinct `aiProvider.connected: false` symptom (a stale Copilot
token, fixed by re-syncing that same token) — this incident had a different
resolution (switching providers entirely) and needs its own entry so a future
session hitting the same cascade of `"Error during investigation: Forbidden"`
failures doesn't have to re-diagnose it from scratch.

## What Changes

- Add a new "Troubleshooting" entry to `CLAUDE.md`, alongside the existing
  `integration-test (version)` / `aiProvider.connected: false` entry,
  documenting:
  - Symptom: `base-group-1`, `intent-edge-cases`, `intent-resolution`, and
    `audit-trail-e2e` CI jobs failing with `"Error during investigation:
    Forbidden"` / `dispatch.ready` false-when-expected-true assertions.
  - Root cause: stale Copilot `AI_PROVIDER_KEY` (`gho_` token) in CI secrets.
  - Fix actually applied: switched CI's `AI_PROVIDER` from `copilot` to
    `deepseek` (matching the real local default), which required wiring
    `AI_PROVIDER_BASE_URL` through `.github/workflows/ci.yml`'s
    `integration-test` matrix env block (deepseek has no hardcoded default
    base URL in `ai-provider-factory.ts`, unlike copilot) and adding
    `AI_PROVIDER_BASE_URL` to `scripts/sync-ci-secrets.sh`'s synced
    variables.
  - Verification: a full green CI run (30250649818) after the fix, versus
    the prior run failing on the same four jobs with the stale-token
    signature.

## Capabilities

### New Capabilities

- `ci-troubleshooting-docs`: `CLAUDE.md`'s Troubleshooting section covers
  known, previously-diagnosed CI failure signatures so a future session
  doesn't have to re-diagnose them from scratch. This change adds one entry
  to that (informal, doc-only) capability.

### Modified Capabilities

(none — no runtime/spec-level behavior changes; `.github/workflows/ci.yml`
and `scripts/sync-ci-secrets.sh` were already changed and merged earlier
today, this change only documents that fix in `CLAUDE.md`)

## Impact

- `CLAUDE.md` only (new Troubleshooting entry). No code changes — the
  underlying CI/script fix (commit `d7863de4`) already shipped; this change
  is purely about writing it down for future reference.
