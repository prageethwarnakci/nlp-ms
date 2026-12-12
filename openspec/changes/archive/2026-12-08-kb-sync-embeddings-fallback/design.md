## Context

See proposal.md (Why) for the problem. The current state that shapes the approach, on `main` at `f3baf493`:

**Embeddings selection (one rule, every process).**
- `EmbeddingService` uses `OPENAI_API_KEY` when it is set. Otherwise it uses `EMBEDDINGS_API_KEY`, then the legacy `CUSTOM_EMBEDDINGS_API_KEY` (`src/core/embedding-service.ts:128-135`).
- On that fallback path it sends requests to `EMBEDDINGS_BASE_URL`, then the legacy `CUSTOM_EMBEDDINGS_BASE_URL` (`:163-166`).
- With no key, it is unavailable, and every ingest fails with `Embedding service not available`.

**Three kinds of pod embed, and each gets its configuration a different way.**
1. **The server container** (`charts/templates/deployment.yaml:126-189`):
   - `EMBEDDINGS_PROVIDER` (`:127`) and `EMBEDDINGS_BASE_URL` when `ai.embeddings.baseURL` is set (`:129-132`).
   - Under `ai.customEndpoint.enabled` and without local embeddings: `CUSTOM_EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS` (`:140-153`). That block also holds the LLM's `CUSTOM_LLM_*` variables (`:134-139`).
   - Under `localEmbeddings.enabled`: a fixed `CUSTOM_EMBEDDINGS_BASE_URL`, a placeholder `CUSTOM_EMBEDDINGS_API_KEY` and `EMBEDDINGS_DIMENSIONS=384` (`:155-162`).
   - `OPENAI_API_KEY` from the Secret (`:176-181`), and `CUSTOM_EMBEDDINGS_API_KEY` from the Secret key `custom-embeddings-api-key` unless local embeddings are on (`:182-189`).
   - Anything in `extraEnv`.
   - No env value refers to another variable: `deployment.yaml` contains no `$(` reference, so the order of these entries carries no meaning.
2. **Ingest Jobs**, built in code by `buildKnowledgeIngestionJobManifest`:
   - They copy `EMBEDDINGS_MODEL`, `EMBEDDINGS_DIMENSIONS` and `EMBEDDINGS_BASE_URL` from the server's own env (`src/core/knowledge-ingestion-job.ts:115-120`).
   - They read the keys only through Secret references (`:147-154`).
   - So they work once the Secret holds `custom-embeddings-api-key`. #324 did that for `dev:deploy`; `nlp-ms.nu` does not do it yet.
3. **The KB git-sync pod**, from the chart template `nlp-ms.kbSyncPodSpec` (`charts/templates/kb-sync-cronjob.yaml:6-69`):
   - The scheduled CronJob uses it (`:77-95`), and so does the `-init` Job, a Helm `post-install,post-upgrade` hook (`:97-115`).
   - The hook's delete policy is `before-hook-creation,hook-succeeded` (`:106`). Both Jobs have `backoffLimit: 1` and `ttlSecondsAfterFinished: 300` (`:88-89`, `:108-109`).
   - For embeddings, the pod gets only `EMBEDDINGS_PROVIDER` (`:21-22`) and `OPENAI_API_KEY` (`:31-36`). This is the gap.

**The worker's exit status.**
- `main()` in `src/jobs/knowledge-git-sync-worker.ts` prints the summary (`:242-245`) and returns.
- Only a thrown error exits 1 (`:248-252`).
- A per-file failure is counted in `filesFailed` and logged (`:145`, `:165`).
- Since #337, unchanged files count in `filesProcessed` and in `filesUnchanged`.

**Who enables KB sync.**
- Only the two dev deploy scripts: `scripts/deploy-dev-complete.sh:298-308` and `scripts/nlp-ms.nu:139-146`, both only when a git token is set. The chart default is `knowledgeSync.enabled: false` (`charts/values.yaml:443-445`).
- The integration runner and CI do not enable it.
- Both scripts wait for Helm, and neither uses `--atomic`:
  - `deploy-dev-complete.sh` runs under `set -euo pipefail` (`:42`) with `helm upgrade --install --reuse-values ... --timeout 8m` (`:368-396`);
  - `nlp-ms.nu` runs `helm upgrade --install ... --wait --timeout 8m` (`:207-230`).

**`nlp-ms.nu` today.**
- It chooses the fallback credential at `:54-58`, before its first cluster command: `kubectl create namespace` at `:162`.
- It appends `EMBEDDINGS_API_KEY` (the key value itself), `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL` and `EMBEDDINGS_DIMENSIONS` to `nlp-ms.extraEnv` (`:83-94`).
- Its Secret has no `custom-embeddings-api-key` (`:186-198`).
- It calls Helm without `--reuse-values`, so each run replaces the release's `extraEnv`.
- `deploy-dev-complete.sh`'s `select_embeddings_credentials` (`:89-119`, #324) is the pattern to mirror: four paths, no key printed.

**Observed on 2026-12-04 (dev cluster, Helm revision 1 installed by `nlp-ms.nu`).**
- The release's `extraEnv` names were `OTEL_*`, `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL`.
- The Secret had no `custom-embeddings-api-key`, and Qdrant had 0 collections.
- A manual sync logged `Embedding service not available` for all 11 files and ended `Complete`.
- The same Job with `EMBEDDINGS_BASE_URL` and `EMBEDDINGS_API_KEY` added ingested 11 files (38 chunks) with no errors.

## Goals / Non-Goals

**Goals:**
- One chart definition of the embeddings variables, rendered into both the server container and the KB-sync container.
- A sync that ingests nothing shows as a failed Job, and fails the dev deploy's hook.
- `nlp-ms.nu` gives the cluster the fallback key the same way `dev:deploy` does.

**Non-Goals:**
- `EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS` as chart values. They still reach the server through `extraEnv` only, and `nlp-ms.nu` now warns about it. Adding values would need a precedence rule against `ai.customEndpoint.embeddingsModel` and `localEmbeddings`, which no current deploy needs.
- Google or Bedrock embedding keys in the KB-sync pod. The server's template sets no Google embedding key either, so both pods behave the same.
- The rest of #329: the Copilot 403 retry, the messages, local integration runs and `.env.example`.
- Changing `scripts/deploy-dev-complete.sh`. Its #324 path already writes the Secret key and the chart value; with the chart fix, the KB-sync pod receives both.
- The hook Job's retention (`ttlSecondsAfterFinished: 300`).

## Decisions

### D1: One named template for the embeddings variables, included by both containers
Add `nlp-ms.embeddingsEnv` to `charts/templates/_helpers.tpl`. It takes the chart root and renders:
- `EMBEDDINGS_PROVIDER`;
- `EMBEDDINGS_BASE_URL`;
- the `customEndpoint` embeddings variables (`CUSTOM_EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_DIMENSIONS`);
- the `localEmbeddings` variables;
- `OPENAI_API_KEY`;
- `CUSTOM_EMBEDDINGS_API_KEY`.

Each is rendered under exactly the conditions it has today. `deployment.yaml` and `kbSyncPodSpec` both include it, and the KB-sync pod's own `EMBEDDINGS_PROVIDER` and `OPENAI_API_KEY` entries are removed. The `CUSTOM_LLM_*` variables stay in `deployment.yaml` because the sync worker does not call the LLM: `knowledge-ingestion.ts` and the worker have no AI provider call.

*Why:* the bug is a copy that drifted. The KB-sync pod spec was written in PRD #1 (`f3394a61`) with only `OPENAI_API_KEY`, while the server's block later gained `baseURL`, `customEndpoint` and `localEmbeddings`. A single definition makes the next embeddings variable reach both containers.

*Alternatives:*
- **Copy the missing variables into `kbSyncPodSpec`.** A smaller diff, but it leaves two lists to keep in step, which is the failure being fixed. The parity test (D5) would catch a future drift, but only after it is written.
- **Give the KB-sync pod the server's `extraEnv`.** `extraEnv` holds unrelated server settings (OTEL, `AI_PROVIDER_BASE_URL`), and today on dev it holds a literal key. Rejected.

*Effect on the server:* its embeddings entries move into one contiguous block, so their order in the rendered list changes. Their names, values and Secret references do not change, and nothing refers to them by `$(...)`.

### D2: Exit 1 only when nothing was ingested and something failed
After printing the summary, `main()` sets the exit status to 1 when `filesProcessed === 0 && filesFailed > 0`, and logs one error line: `requestId`, source identifier, `filesFailed`, and `errors[0].error`. It sets `process.exitCode` rather than calling `process.exit()`, so the summary on standard output is flushed first.

*Why this threshold:*
- One bad document (for example, missing frontmatter, as in the existing integration case: 1 processed, 1 failed) should not fail every 6-hourly run or block a deploy, and per-file errors are already logged.
- "Nothing ingested and something failed" is what an unusable embedding provider, a wrong base path with failing files, or a broken plugin produces.
- `chunksCreated === 0` is not the test, because unchanged files legitimately create no chunks (#337).
- A run with no files at all is not a failure of the sync.

*Alternatives:*
- **Exit 1 on any failed file.** Blocks deploys for one malformed document.
- **A failure ratio.** It needs a tuning value that nothing here can justify.

### D3: A failed sync fails the deploy (owner decision, 2026-12-04)
The hook Job runs the same worker, so D2 makes Helm report `post-install hooks failed` (or `post-upgrade`) after the Job's two attempts. Both dev deploy scripts then stop:
- `set -e` in `deploy-dev-complete.sh`;
- a failing external command in `nlp-ms.nu`.

The workloads keep running, because the hook runs after they are applied. The failed hook Job is not deleted by the hook policy, but the TTL controller removes it 5 minutes after it fails.

*Why:* on 2026-12-04 the empty KB was found only through a later `SPEC_NOT_FOUND`. Failing at deploy time names the Job whose log has the cause.

*Alternatives:*
- **Warn without failing.** The hook would need to exit 0 while the CronJob exits 1, and the scripts would need their own KB check, because a successful hook Job is deleted at once.
- **Keep exit 0.** Leaves the problem invisible.

The owner chose to fail the deploy.

### D4: `nlp-ms.nu` mirrors `select_embeddings_credentials`
The selection at `nlp-ms.nu:54-58` becomes the same four paths as `deploy-dev-complete.sh:89-119`:
1. **`OPENAI_API_KEY` set:** the Secret gets `openai-api-key`, and Helm gets `--set-string nlp-ms.ai.embeddings.baseURL=` (empty).
2. **`OPENAI_API_KEY` unset, both fallback variables set:** the Secret gets `custom-embeddings-api-key`, and Helm gets `--set-string nlp-ms.ai.embeddings.baseURL=<url>`.
3. **Only one fallback variable set:** an error that names the missing variable, raised before `:162`.
4. **None set:** an empty `openai-api-key` and a warning that names all three.

`EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` are no longer appended to `extraEnv`. `EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS` still are, with the warning from the spec. The `.env` writes at `:253-262` are unchanged: they are the local MCP client's settings, not the cluster's.

*Why the empty pin on path 1:* `nlp-ms.nu` does not reuse values, but `dev:deploy` does (`--reuse-values`, `deploy-dev-complete.sh:370`) on the same release. Pinning keeps the release values honest whichever script ran last, as #324 does.

### D5: Tests
- **Chart.** New `tests/unit/helm/kb-sync-cronjob.test.ts`, which renders with `helm template`, like `embeddings-env.test.ts`. For each value combination in the `knowledge-git-sync` spec, it checks:
  - that the CronJob's and the hook Job's containers carry exactly the server container's embeddings entries;
  - that no container has a duplicate name.

  The embeddings entries are the names matching `EMBEDDINGS_`, `CUSTOM_EMBEDDINGS_` or `OPENAI_API_KEY`, with value or Secret reference.

  It also pins the server's entries for each combination against the values rendered on `main`, recorded before the refactor, so D1 cannot change them silently. `embeddings-env.test.ts` must stay green unchanged.
- **Worker.** `tests/unit/jobs/knowledge-git-sync-worker.test.ts` covers the four exit cases of the spec (every file failed, some failed, no files, all unchanged) and the error line's fields. The decision is a small exported function, `decideKnowledgeGitSyncExit`, so it can be tested without spawning the process, and `main()` applies it.

  The RED phase needs no production edit:
  - The test loads the module with a dynamic `import()` and reads the export through a `Record<string, unknown>` view. It compiles and type-checks before the export exists.
  - Importing does not run `main()` (`require.main === module`, `knowledge-git-sync-worker.ts:248`).
  - Its first assertion, `typeof decide === 'function'`, fails on `main` with an `AssertionError`, not an import error.

  Spawning the built worker in a child process was considered and rejected. It needs a git repository, the plugin and the embedding service, or mocks for all three across a process boundary, and the integration case below already runs the real worker end to end. That integration case is also what shows `main()` applies the decision.
- **`nlp-ms.nu`.** New `tests/unit/scripts/nlp-ms-nu-embeddings.test.ts`, modelled on `deploy-dev-complete-embeddings.test.ts`. It runs the real script in `nu`, in a sandbox, with recording `kubectl` / `helm` stubs first on `PATH`, made-up keys, and a check that no key value appears in Helm arguments or output.

  This first said CI has no `nu`. That was wrong: CI's unit job runs after "Install Devbox", which provides nushell. #333 (#329 items 1-6, merged before this change) added the same test file. Its harness finds `nu` on PATH or in the checkout's devbox profile, and fails in CI when it cannot (`process.env.CI`). The merged file keeps that harness and this change's cases.
- **Integration.** `tests/integration/workflows/kb-gitknowledgesource-sync.test.ts` gets a negative case:
  - the real worker in a one-off Job, with no embeddings credential (empty `OPENAI_API_KEY` and no fallback) and one fixture file with valid frontmatter;
  - the Job reaches `Failed` (`backoffLimit: 0`);
  - its log has the summary with `filesProcessed: 0, filesFailed: 1` and the error line.

  The existing case (1 processed, 1 failed) already shows that a partial failure stays `Complete`; it is unchanged.

## Risks / Trade-offs

- **[An embedding outage during a dev deploy now fails the deploy]** → By owner decision (D3). Only a total failure counts, so one bad file or a partly working provider does not block. `docs/troubleshooting.md` gives the hook Job's name, the 5-minute window for its log, and the manual re-run: `kubectl create job --from=cronjob/<name> <job>`.
- **[The failed hook Job's log disappears after 5 minutes]** → The worker's error line names the cause in one line, and the troubleshooting entry shows how to re-run the sync by hand to see it again. Changing the hook's TTL is out of scope (Non-Goals).
- **[D1 changes the order of the server's env entries]** → No entry refers to another (no `$(` in `deployment.yaml`). The new test pins the server's entries per value combination, and `embeddings-env.test.ts` keeps checking for duplicates.
- **[`EMBEDDINGS_MODEL` / `EMBEDDINGS_DIMENSIONS` set through `nlp-ms.nu` reach the server and ingest Jobs, but not the KB-sync pod]** → The sync pod would embed with the provider's defaults, and the vectors would not match the server's. `nlp-ms.nu` warns when either is set on the fallback path. No current dev deploy sets them; the Copilot setup uses the defaults.
- **[A change to `nlp-ms.nu` breaks a path]** → The suite runs in CI, through the devbox profile, and fails there when nushell is missing. The chart test, which covers the part every deploy depends on, runs in CI too.
- **[A release first installed by an older `nlp-ms.nu` keeps the literal key in `extraEnv` under `dev:deploy`'s `--reuse-values`]** → One run of the new `nlp-ms.nu` replaces `extraEnv` (it does not reuse values). The troubleshooting entry says so.

## Migration Plan

- The chart change and the worker change ship together; the worker change needs a new nlp-ms image. On a dev cluster, re-run `nlp-ms.nu` (or `dev:deploy`) after the image is built. The first sync, run by the hook, should report `filesProcessed` above 0.
- Nothing is stored differently, so there is no data migration.
- **Rollback:** revert the PR and redeploy. The chart then renders the old lists, and the worker exits 0 again. A Secret key `custom-embeddings-api-key` written by the new `nlp-ms.nu` is harmless to the old chart, whose server reads it too (`deployment.yaml:182-189`).
