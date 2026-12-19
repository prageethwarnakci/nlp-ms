## 1. Setup

- [x] 1.1 Worktree on `agent/dispatch-fix-643-body-limit`, cut from `main` at 35ccd7ff; issue #643 claimed by the dispatcher with `status: in progress`. Verified 2026-12-16.

## 2. Tests first

- [x] 2.1 `packages/agentic-tools/tests/unit/server-body-limit.test.ts` and `tests/unit/helm/plugin-body-limit.test.ts`. Verified 2026-12-16 failing before the code (the plugin file had no module to import; 5 of the 7 chart cases failed).
- [x] 2.2 `tests/integration/tools/plugin-body-limit.test.ts`, in the `infra` batch and, by the `plugin` stem, in the CI job `base-group-2`.

## 3. Code

- [x] 3.1 The limit in `server.ts` and `index.ts`.
- [x] 3.2 The chart sets `AGENTIC_TOOLS_MAX_BODY_BYTES`.
- [x] 3.3 Review CR-001: the chart reads `KNOWLEDGE_CONTENT_MAX_LENGTH` from `extraEnv` (3 of the new chart cases failed before). Review CR-002: the sync's handling of a refused file is pinned and documented. Verified 2026-12-16.

## 4. Texts outside the code

- [x] 4.1 `docs/ai-engine/setup/deployment.md`, `SECURITY.md`, `charts/values.yaml` and `changelog.d/643-plugin-execute-body-limit.bugfix.md`.

## 5. Verification

- [x] 5.1 On a Kind cluster of this unit's own, with the AI provider stub: the 6 cases of `plugin-body-limit`, `plugin`, `plugin-auth`, `manage-knowledge-failed-ingest-job` passed, and `manage-knowledge` passed but for 5 cases that call the AI provider, which the stub refuses. Verified 2026-12-16; `mirror-ci` runs them with a real provider.
- [x] 5.2 Cross-Agent Review. **Archive check 2026-12-17:** the Cross-Agent Review is recorded in the description of PR #731 (I found no review file for it): terra (`gpt-6.1-terra`) reported CR-001 and CR-002 (both Medium). CR-002 is resolved (documented and pinned by a test). CR-001 was fixed for numbers, and the rest, a content maximum above 10,485,760 that `extraEnv` takes from `valueFrom` or `$(VAR)` while `KNOWLEDGE_INGESTION_MODE=direct`, was closed by the reviewer after the requester accepted it as a limitation. A later SonarCloud refactor was reviewed and approved with no finding. `mirror-ci` was success on the final head 298cc3ff (run 49812297054, status 2026-12-16T14:15:17Z), and the PR was merged at 14:15:48Z as a399a4b8.
