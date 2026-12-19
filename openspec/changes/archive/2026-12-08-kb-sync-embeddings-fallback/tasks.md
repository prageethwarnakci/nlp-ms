Execution order: one worktree, one session at a time. Run targeted tests only: each file on its own, never the full unit or integration suites.

Order of the groups:
- Group 1 (setup and baselines), then group 2 (tests, RED), then group 3 (implementation), then group 4 (docs), then group 5 (verification), then group 6 (review and PR).
- Group 2 is written and seen RED before any file in group 3 is edited.

## 1. Setup and baselines

- [x] 1.1 Work in `/Users/prageeth.warnak/workspace/ai/nlp-ms-kb-sync-embeddings-fallback` on branch `fix/kb-sync-embeddings-fallback`, based on `main` at `f3baf493`. Verify: clean `git status`, dependencies installed, `helm` and `nu` on `PATH` (devbox profile). The spec merged through PR #340 (`cef4faa9`). The implementation is on branch `fix/kb-sync-embeddings-fallback-impl` in the same worktree, based on `cef4faa9`, with a clean `git status` at the start. `node_modules` is linked from the main checkout; `helm` v3.20.2 and nu 0.112.2 come from the devbox profile.
- [x] 1.2 Record the server container's embeddings entries as rendered by `helm template` on `main`, for each value combination in the `knowledge-git-sync` spec (default, `ai.embeddings.baseURL`, `localEmbeddings.enabled`, `ai.customEndpoint` with its embeddings settings). Keep the record as the expected fixture for 2.1. Verify: the fixture exists and was produced from unmodified templates. Recorded from `f83a8edf` with `charts/` unmodified (helm v3.20.2) as `tests/unit/helm/fixtures/kb-sync-server-embeddings-env.json`: the four spec combinations plus `ai.customEndpoint` together with `localEmbeddings.enabled`, which exercises the nested `not localEmbeddings.enabled` condition.
- [x] 1.3 `openspec validate kb-sync-embeddings-fallback --strict` passes before any test or implementation file changes. Passed at `9601c659`, the reviewed spec, before any test file was written.

## 2. Tests first (RED)

- [x] 2.1 New `tests/unit/helm/kb-sync-cronjob.test.ts`, for every value combination of the spec:
  - the CronJob's and the hook Job's containers carry exactly the server container's embeddings entries;
  - no container has a duplicate env name;
  - the server's entries equal the 1.2 fixture.

  Verify: run alone. It fails on the parity assertions (missing `EMBEDDINGS_BASE_URL` / `CUSTOM_EMBEDDINGS_API_KEY` in the KB-sync containers), not on setup. Recorded RED: 15 failed / 17 passed (32). The 15 are the 10 CronJob/hook Job parity cases and the 5 scenario cases; the server-equals-fixture, no-duplicate, own-entries, extraEnv and fixture-coverage cases pass on `main`.
- [x] 2.2 `tests/unit/jobs/knowledge-git-sync-worker.test.ts`, a new `describe` block for the exit decision. No production file is edited in this group.
  - The block loads the worker module with `await import('../../../src/jobs/knowledge-git-sync-worker')` and reads `decideKnowledgeGitSyncExit` through a `Record<string, unknown>` view of the module. That way the file compiles and type-checks while the export does not exist yet.
  - Importing the module does not run `main()` (`require.main === module` guard).
  - Its first assertion is `expect(typeof decide).toBe('function')`.
  - Then the cases: every file failed (exit code 1), some failed (0), no files (0), all unchanged (0). The failure case also returns the error line's fields: `requestId`, source identifier, `filesFailed`, and the first error's message.

  Verify: `npx vitest run --config=vitest.unit.config.ts tests/unit/jobs/knowledge-git-sync-worker.test.ts`. The new cases fail with `AssertionError: expected 'undefined' to be 'function'`, and the file's existing cases still pass. Record both counts. Recorded RED: 4 failed (the 4 new cases, each with that AssertionError) / 11 passed (the existing cases), 15 in all.
- [x] 2.3 New `tests/unit/scripts/nlp-ms-nu-embeddings.test.ts`, modelled on `deploy-dev-complete-embeddings.test.ts`: the real `scripts/nlp-ms.nu` in `nu`, in a sandbox, with recording `kubectl`/`helm` stubs and made-up keys. It covers every scenario of the `dev-deploy-embeddings-credentials` spec, and checks that no key value appears in Helm arguments or output. It is skipped when `nu` is not on `PATH`, with the reason in the suite title. Verify: run alone with `nu` available; RED on assertions. Recorded RED with nu 0.112.2: 12 failed (12), all on assertions: no `baseURL` pin, no `custom-embeddings-api-key`, the key in `extraEnv`, exit 0 with cluster calls on an incomplete pair, and no warning. Without `nu` on PATH: 12 skipped.
- [x] 2.4 (tester) `tests/integration/workflows/kb-gitknowledgesource-sync.test.ts`, negative case:
  - the real worker in a one-off Job with no embeddings credential and one fixture file with valid frontmatter;
  - expect the Job `Failed` with `backoffLimit: 0`, a summary with `filesProcessed: 0, filesFailed: 1`, and the error line.

  Verify: run only this file against the test cluster (check the shared cluster's ownership first). RED because the Job reaches `Complete`.

  Recorded RED (committed as `f83a8edf`): `--file kb-gitknowledgesource-sync.test.ts --test "should fail the Job when a real git-sync run ingests nothing because no embeddings credential is configured"`, on a fresh `nlp-ms-test` cluster that this task created (two idle checks first). Result: 1 failed / 7 skipped, `expected 'Complete' to be 'Failed'`. The summary on `main` already had `filesProcessed: 0, filesFailed: 1` and `Embedding service not available`, with no run-level error line.

## 3. Implementation

- [x] 3.1 `nlp-ms.embeddingsEnv` in `charts/templates/_helpers.tpl` (design D1), included by `deployment.yaml` and `nlp-ms.kbSyncPodSpec`, with the duplicated entries removed. Verify: 2.1 GREEN, `tests/unit/helm/embeddings-env.test.ts` GREEN unchanged, `helm lint charts`. GREEN: `kb-sync-cronjob.test.ts` 32 passed, `embeddings-env.test.ts` 5 passed (file unchanged), `helm lint charts` 0 failed. The server container's env, compared with the pre-change render for all five combinations, has the same entries in a different order (the embeddings entries are now contiguous, and `CUSTOM_LLM_BASE_URL` follows them); every other rendered document is identical.
- [x] 3.2 The exit decision in `src/jobs/knowledge-git-sync-worker.ts` (design D2):
  - the exported `decideKnowledgeGitSyncExit(summary, requestId)`;
  - `main()` applies it after printing the summary: on exit code 1 it logs the error line and sets `process.exitCode = 1`.

  Verify: the 2.2 command, all cases GREEN; `npm run build`. That `main()` applies the decision is shown by 2.4 / 3.4 (the Job reaches `Failed`). Recorded GREEN: 15 passed; `npm run build` exit 0.
- [x] 3.3 The embeddings selection in `scripts/nlp-ms.nu` (design D4):
  - four paths;
  - Secret key `custom-embeddings-api-key`;
  - `--set-string nlp-ms.ai.embeddings.baseURL`;
  - no key in `extraEnv`;
  - the model/dimensions warning;
  - the incomplete-pair error before the first `kubectl` call.

  Verify: 2.3 GREEN with `nu` available. Recorded GREEN with nu 0.112.2: 12 passed (12 skipped without `nu` on PATH); `deploy-dev-complete-embeddings.test.ts` still 10 passed.
- [x] 3.4 (tester) Rebuild the image into the test cluster, then confirm 2.4 GREEN and the existing cases of that file still GREEN. Verify: one run of that file only.

  Recorded GREEN: `--skip-cluster` (image rebuilt from the worktree) with the same `--file`/`--test`: 1 passed / 7 skipped, runner exit 0. The deployed worker contains `decideKnowledgeGitSyncExit`, checked by grepping it in the pod.

  The file's other 7 cases were not run locally. They ingest real content, and this machine's test cluster has no working embeddings: `.env` has no `OPENAI_API_KEY`, the runner writes only `openai-api-key` (#329 item 5), and Netskope blocks OpenAI from inside kind. CI, which reaches OpenAI, runs them.

## 4. Documentation and changelog

- [x] 4.1 `docs/troubleshooting.md`: an empty KB after a dev deploy, and `post-install hooks failed` from the KB-sync hook. Include the hook Job's name, its 5-minute log window, the manual re-run command, and the one-time re-run of `nlp-ms.nu` for releases that still carry the key in `extraEnv`. Verify: commands checked against the dev cluster.

  Written as the new subsection "An empty KB, or a deploy that stops on the KB-sync hook (GitHub issue #329)". The #302 section's stale sentence about `nlp-ms.nu` is replaced.
  - The Qdrant check, the manual re-run and the CronJob env check were run verbatim on `nlp-ms-dev`.
  - The Helm hook error and the failed hook Job's log were captured on the task's own `nlp-ms-test` cluster at 12:06Z: enabling `knowledgeSync` with an embeddings key that Netskope blocks gave `post-upgrade hooks failed ... BackoffLimitExceeded`, and both pods exited 1. The release was then rolled back (revision 3, "Rollback to 1"), the hook Job deleted, and 0 kb-sync objects left.
  - Found while capturing: when the key exists but the API fails, the summary's `errors[].error`, and so the error line's `firstError`, is only `Document ingestion failed`. The cause is in the per-document `Document ingestion failed` log line. The doc says so; making the summary carry the cause is a possible follow-up.
- [x] 4.2 Changelog fragment `changelog.d/329-kb-sync-embeddings-fallback.bugfix.md`. Verify: the file exists, in the `<desc>.<type>.md` format.

## 5. Verification

- [x] 5.1 `npm run build`, `npm run lint`, `helm lint charts`, and `npm run typecheck:tests` at or below its baseline. Each test file of groups 2 and 3 is run once more, alone, and is GREEN. `openspec validate kb-sync-embeddings-fallback --strict` passes. The `nlp-ms.nu` test's command, `nu --version`, and pass count go into the PR description. CI runs that suite too, with nushell from devbox (see design D5, as corrected after #333).

  Recorded:
  - Build and lint (`src/`) pass, and `npx eslint` on the three new or changed test files passes.
  - `node scripts/check-test-types.js`: 76 errors, none above the baseline.
  - `helm lint charts`: 0 failed. The change is valid.
  - Each file alone with `npx vitest run --config=vitest.unit.config.ts <file>`:
    - `kb-sync-cronjob` 32 passed;
    - `embeddings-env` 5 passed;
    - `knowledge-git-sync-worker` 15 passed;
    - `nlp-ms-nu-embeddings` 12 passed (nu 0.112.2);
    - `deploy-dev-complete-embeddings` 10 passed.
- [x] 5.2 End to end on the dev cluster:
  - deploy with `nlp-ms.nu` and the fallback pair;
  - the hook sync reports `filesProcessed` above 0;
  - `resolveIntent "create lb in sydney"` returns `dispatch.ready: true`;
  - the Deployment's spec holds no literal embeddings key;
  - the KB-sync pod has no `EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS`, and the stored vectors are 1536 long, the provider default and what the server queries with.

  Verify: record the outputs, with no key values.

  Recorded on 2026-12-04 on `nlp-ms-dev`:
  - **Image:** `nlp-ms-dev-local:latest`, built from `b8524db9` and imported with `ctr`.
  - **Deploy:** `nu nlp.nu apply nlp-ms --enable-tracing true` with the local-image flags, `OPENAI_API_KEY` unset, and `KUBECONFIG` set to the dev kubeconfig.
    - It printed `Embeddings: EMBEDDINGS_API_KEY at EMBEDDINGS_BASE_URL, OPENAI_API_KEY not set (Secret key custom-embeddings-api-key, chart value nlp-ms.ai.embeddings.baseURL)`.
    - Helm revision 2 deployed, nu exit 0.
  - **Re-embed check.** Beforehand, one document (`ran-energy/spec-identity-catalogue.md`, 1 chunk) was deleted with `deleteByUri`, so that a sync had to embed something.
    - The scheduled CronJob run `nlp-ms-kb-sync-company-operations-29939760` was created at 12:00:05Z from the new pod spec (`EMBEDDINGS_BASE_URL`, `CUSTOM_EMBEDDINGS_API_KEY`). It printed `{"filesProcessed":11,"filesUnchanged":0,"filesFailed":0,"chunksCreated":38,...}` and re-embedded the deleted document (1536-long vector).
    - The release's hook `nlp-ms-kb-sync-company-operations-init` ran afterwards, 12:00:40–12:00:47Z, phase `Succeeded`. Its Job and log are deleted on success.
    - A manual `kubectl create job --from=cronjob/...` afterwards: `Complete`, `filesProcessed: 11, filesUnchanged: 11, filesFailed: 0`.
  - **Specs:**
    - The Deployment has `EMBEDDINGS_BASE_URL` as a chart value and `CUSTOM_EMBEDDINGS_API_KEY` / `OPENAI_API_KEY` as optional Secret references, with no literal key and no embeddings entry in `extraEnv`.
    - The Secret holds `custom-embeddings-api-key`, and no `openai-api-key`.
    - The CronJob's container has the same four embeddings entries, and no `EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS`.
  - **Vectors:** Qdrant `knowledge-base` has vector size 1536, and the new chunks record `embeddingModel: openai/text-embedding-3-small/1536`.
  - **Resolve:** `resolveIntent "create lb in sydney"` returned `resolved: true`, no warnings, `dispatch.ready: true`, semantic AI and deterministic both `SUCCESS`.
  - **Side effect:** the version-1 chunks from the manual sync earlier that day, made with an image older than #337, carry no `embeddingModel` and a different `checksum`. #337's unchanged check therefore treated the other 10 documents as changed, and that run stored them as version 2, retiring version 1. Qdrant holds 38 active and 37 retired points; retired versions are kept by design. This is a one-time effect of moving to #337's image, not of this change.

## 6. Review and pull request

- [x] 6.1 Open the PR (references #329 items 4, 7, 8 and this change) and a `code` Cross-Agent Review request at the same time. Verify: the PR and `.agent-reviews/active/` request both exist. (PR #342 merged as f81fc2be; the review request file was not re-checked at archive time.)
- [x] 6.2 The review reaches a terminal state and CI passes. Verify: every finding is RESOLVED, CLOSED or a closed DISAGREED; checks are green. (PR #342: all 20 checks passed, 1 neutral; the findings themselves were not re-read at archive time.)
