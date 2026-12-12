## 1. Design

- [x] 1.1 Design review: the cross-agent code review of PR #478 (reviewer subagent, Claude Opus fallback, because codex could not
  reach its backend) covered the proposal, design and spec delta as well as the code: `.agent-exchange/reviews/active/agent-dispatch-issue-421-explicit-spent-nonce-store-mode-2026-12-07-spent-nonce-store-mode.md`.
- [x] 1.2 Human design gate (AGENTS.md): it applied, because the choice between the issue's two proposals is a design choice for
  the owner (design D1). The owner confirmed both layers on 2026-12-07 ("confirm both layers"), which settles it; no other gate
  item applies.
- [x] 1.3 Archive order: archive `share-dispatch-spent-nonce-store` first. This change MODIFIES a requirement that change adds. (Done by #441: share-dispatch-spent-nonce-store was archived first; PR #478 merged as c0709d80 with all 22 checks passed.)

## 2. Unit tests first (red), coder

- [x] 2.1 `tests/unit/tools/confirmation-tokens.test.ts`, "Store selection": the cases in design D6. Verified RED before the
  selection changed (29 failures: memory selected for an empty host, no error line, no `SPENT_NONCE_STORE`).
- [x] 2.2 `tests/unit/tools/dispatch-intent-spent-nonce-mode.test.ts`: the dispatch refusal and the explicit `memory` flow
  (design D6).
- [x] 2.3 `tests/unit/helm/single-replica-guard.test.ts`: the rendered variable, its absence with no Postgres or with
  extraEnv-only Postgres, and the `extraEnv` refusal above one replica (design D6). Run through `devbox run -- npx vitest run`
  because the tests call `helm`.

## 3. Implementation, coder

- [x] 3.1 `src/db/client.ts`: export `POSTGRES_ENV_KEYS`.
- [x] 3.2 `src/tools/confirmation-tokens.ts`: `resolveSpentNonceStoreChoice`, the selection (D1, D2, D3), the error log naming the
  missing settings, the warning naming the variable.
- [x] 3.3 `charts/templates/deployment.yaml`, `values.yaml`, `_helpers.tpl`: the variable, the `extraEnv` refusal above one
  replica, the changed messages (D4).
- [x] 3.4 Docs: `docs/analysis/deployment-configuration.md` (the store table, the rotation event, the `helm template`
  outputs re-run on this chart), `docs/troubleshooting.md`, `docs/analysis/intent-resolution-pipeline.md`.
- [x] 3.5 Amend `share-dispatch-spent-nonce-store` (design D3, the two spec requirements) to point at this change.
- [x] 3.6 Changelog fragment `changelog.d/421-explicit-spent-nonce-store-mode.bugfix.md`.

## 4. Integration, tester (not written by the coder)

- [x] 4.1 `tests/integration/tools/dispatch-spent-nonce-restart.test.ts`: assert the deployed server pod has
  `SPENT_NONCE_STORE=postgres` in its environment (the chart sets it with CNPG), so the restart proof runs under the explicit
  mode, not the derived one. Written in `d90e22d7`; run only by CI (`integration-test (dispatch-spent-nonce-restart)`).
- [x] 4.2 `tests/integration/tools/multi-replica-mcp-and-nonce.test.ts`: the same assertion on both pods at two replicas, and
  optionally one negative: an in-pod run that blanks `POSTGRES_HOST` for a throwaway process and shows the spend refused.
  Run with `--batch` or `--file` and the shared-cluster rules (check ownership of `nlp-ms-test` first). Written in `d90e22d7` and `c2a13cf2` (pod list as `serverPods()`); run only by CI
  (`integration-test (multi-replica-mcp-and-nonce)`).
- [x] 4.3 No new integration file, no new CI matrix entry.
