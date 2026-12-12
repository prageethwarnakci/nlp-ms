Execution order (one session, one worktree; targeted test runs only, each file on its own, never the full unit or integration suites; tests are written and seen RED before any implementation file is edited):

- Group 2 (tests, RED) before group 3 (implementation) before group 4 (comments and docs) and group 5 (verification), then group 6 (review and pull request).

## 1. Setup

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-315-kb-log-comments` on branch `agent/dispatch-issue-315-kb-log-comments`, based on `main` at `b2f5d3c0`, clean `git status`, dependencies installed (`npm ci`), `.agent-reviews` linked (`scripts/link-agent-reviews.sh`)
- [x] 1.2 Every reader of the closing log line and of the helper's note found (design Context, D3): the worker's unit test, `docs/troubleshooting.md` and the main spec read the line; the #305 delta and `docs/troubleshooting.md:120` describe the note without its wording
- [x] 1.3 How Node reports a `spawnSync` timeout measured (design Context): Node v26.13.1, `ETIMEDOUT` with `signal` `SIGTERM`; a missing binary is `ENOENT`
- [x] 1.4 `openspec validate reconcile-closing-line-scanned-chunks --strict` passes before any implementation starts

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/jobs/knowledge-reconcile-worker.test.ts`: the closing log line of a normal run, a dry run and a truncated scan carries `scannedChunks` with the summary's value
- [x] 2.2 `tests/unit/ci/outgoing-pod-log.test.ts`: a listing that does not answer within `listingTimeoutMs` gives one note that says it timed out after the bound, follows nothing, throws nothing, prints nothing, and leaves no `kubectl` running; a `kubectl` that cannot be started is still `kubectl could not run`
- [x] 2.3 Run each changed test file alone and record RED for the right reason: `knowledge-reconcile-worker` 3 failed / 18 passed (`scannedChunks` missing from the closing line); `outgoing-pod-log` 1 failed / 14 passed (the note said `kubectl could not run: spawnSync .../kubectl ETIMEDOUT`)

## 3. Implementation

- [x] 3.1 `src/jobs/knowledge-reconcile-worker.ts`: `scannedChunks` in the closing log line (design D1)
- [x] 3.2 `tests/integration/tools/helpers/outgoing-pod-log.ts`: `listingTimeoutMs` and the timeout note (design D2); verify 2.1 and 2.2 GREEN: `knowledge-reconcile-worker` 21 passed, `outgoing-pod-log` 15 passed
- [x] 3.3 Mutation checks: each fix reverted turns a test RED; restored. Drop `scannedChunks` from the closing line; log it from `scanPages`; drop the `ETIMEDOUT` branch; report every error as a timeout; ignore `listingTimeoutMs`; name the default bound in the note (6 mutants, 6 killed)

## 4. Comments, docs and changelog

- [x] 4.1 `packages/agentic-tools/src/qdrant/operations.ts`: the `storeIfAbsent` comment (design D5)
- [x] 4.2 `charts/values.yaml`: the `knowledgeReconcile` comment (design D5); defaults unchanged (the file parses to the same values as on `main`, checked with `js-yaml`)
- [x] 4.3 `docs/troubleshooting.md`: the reconciler's check run re-run against the changed code (real output), and the note under it
- [x] 4.4 `changelog.d/315-reconcile-closing-line-scanned-chunks.misc.md`

## 5. Verification

- [x] 5.1 Each changed or related test file alone: `knowledge-reconcile-worker` 21, `outgoing-pod-log` 15, `pod-log-capture` 86, `knowledge-cutover-reconciler` 50, all passing. `tests/unit/helm/kb-reconcile-cronjob.test.ts` cannot run on this server (`spawnSync helm ENOENT`, no `helm` installed); CI runs it
- [x] 5.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` 78, not above its baseline of 78
- [x] 5.3 `openspec validate reconcile-closing-line-scanned-chunks --strict` passes

## 6. Review and pull request

- [x] 6.1 Pull request with "Closes #315", the changelog fragment and the Cross-Agent Review request opened together; `codex exec ... < /dev/null`, or the `reviewer` subagent if it fails (said in the PR) Status (archive, #330): done; PR #320 (`Closes #315`) adds `changelog.d/315-reconcile-closing-line-scanned-chunks.misc.md` and records the request file and a Codex (`gpt-5.6-terra`, medium) review run with `codex exec ... < /dev/null`.
- [x] 6.2 Every review finding answered; CI result recorded in the PR body; not merged Status (archive, #330): done; PR #320 records the Codex review with no actionable findings and CI run 47268475975 on `64b31de0` passing 18/18 jobs on the first attempt. The owner merged it as `0f32b9ca`.
