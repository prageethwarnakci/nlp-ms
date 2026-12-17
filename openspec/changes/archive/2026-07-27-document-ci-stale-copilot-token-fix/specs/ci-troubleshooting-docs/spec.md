## ADDED Requirements

### Requirement: CLAUDE.md documents the CI stale-Copilot-token / deepseek-switch incident
`CLAUDE.md`'s Troubleshooting section SHALL include an entry for the
2026-07-27 CI incident (four `integration-test` jobs failing on
`"Error during investigation: Forbidden"` / dispatch-readiness assertions,
root-caused to a stale Copilot `AI_PROVIDER_KEY`), covering the symptom, root
cause, and the fix actually applied (switching CI to `AI_PROVIDER=deepseek`
and wiring `AI_PROVIDER_BASE_URL` through `.github/workflows/ci.yml` and
`scripts/sync-ci-secrets.sh`).

#### Scenario: A future session hits the same failure signature
- **WHEN** a future session sees `integration-test` jobs
  (`base-group-1`, `intent-edge-cases`, `intent-resolution`,
  `audit-trail-e2e`) failing with `"Error during investigation: Forbidden"`
  or unexpected `dispatch.ready: false` assertions
- **THEN** `CLAUDE.md`'s Troubleshooting section names this exact signature,
  the stale-Copilot-token root cause, and the deepseek-switch fix, so the
  session can recognize and resolve it without re-diagnosing from scratch

#### Scenario: The new entry does not overwrite the existing token-staleness entry
- **WHEN** a reader looks at `CLAUDE.md`'s existing
  `integration-test (version)` / `aiProvider.connected: false` troubleshooting
  entry (root cause: stale token, fix: re-sync the same token)
- **THEN** that entry is unchanged, and the new entry for this incident
  (root cause: CI pinned to `copilot`, fix: switch provider to `deepseek`)
  appears as a separate entry directly after it
