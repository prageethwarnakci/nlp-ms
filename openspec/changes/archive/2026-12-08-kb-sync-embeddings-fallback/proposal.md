## Why

When `OPENAI_API_KEY` is not set, nlp-ms embeds with `EMBEDDINGS_API_KEY` at `EMBEDDINGS_BASE_URL` (`src/core/embedding-service.ts:128-135`, `:163-166`). The server gets both variables, but the KB git-sync worker does not. Its pod spec, which both the scheduled CronJob and the Helm post-install/post-upgrade hook Job use, passes only `OPENAI_API_KEY` (`charts/templates/kb-sync-cronjob.yaml:31-36`).

So on a cluster that uses the fallback, every sync fails every file with `Embedding service not available` and the KB stays empty. The worker then exits 0 (`src/jobs/knowledge-git-sync-worker.ts:242-245`), so the CronJob run and the deploy's hook both report success.

This was found on 2026-12-04 on a fresh dev cluster installed by `scripts/nlp-ms.nu` (Copilot embeddings, because Netskope blocks OpenAI from the cluster):
- Qdrant had no collections, and `resolveIntent "create lb in sydney"` returned `SPEC_NOT_FOUND`.
- A manual sync reported `filesProcessed: 0, filesFailed: 11` and still showed `Complete`.

GitHub issue #329, items 4, 7 and 8 (comment of 2026-12-04).

## What Changes

- **The KB-sync pod gets the server's embeddings configuration.** This covers the CronJob and the hook Job, which share one pod spec.
  - It gets the same embeddings variables the server Deployment renders: `EMBEDDINGS_BASE_URL` from `ai.embeddings.baseURL`, the `custom-embeddings-api-key` Secret key as `CUSTOM_EMBEDDINGS_API_KEY`, and the `customEndpoint`/`localEmbeddings` embeddings variables.
  - One chart template renders these variables for both pods, so they cannot drift apart again.
- **`scripts/nlp-ms.nu` puts the fallback key into the Secret, not into `extraEnv`** (#329 item 4, decided there). This mirrors what #324 did for `scripts/deploy-dev-complete.sh`.
  - When `OPENAI_API_KEY` is not set and both `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` are, the key goes into `nlp-ms-secrets` as `custom-embeddings-api-key` and the URL into the chart value `nlp-ms.ai.embeddings.baseURL`.
  - Neither goes through `extraEnv` any more, so no key value is written into the Deployment's spec.
  - When only one of the two is set, the script stops before it changes the cluster.
- **The KB git-sync worker exits non-zero when it ingested nothing and at least one file failed.**
  - It still prints its summary first.
  - A run with at least one ingested file, or with no files at all, still exits 0.
  - **BREAKING (dev deploys only):** `knowledgeSync` is enabled only by `scripts/nlp-ms.nu` and `scripts/deploy-dev-complete.sh`. In both, a sync that ingests nothing now fails the post-install/post-upgrade hook, so `helm upgrade` and the deploy script stop with an error. The owner chose this on 2026-12-04. The failed hook Job stays for 5 minutes (its `ttlSecondsAfterFinished`), so its log shows the cause during that time.

## Capabilities

### New Capabilities

- `knowledge-git-sync`: the KB git-sync worker's pod gets the same embeddings configuration as the server, and its exit status reports a sync that ingested nothing.
- `dev-deploy-embeddings-credentials`: how the dev deploy scripts give the cluster the embeddings fallback credential. The key goes into the Secret, never into `extraEnv`; the URL goes into a chart value; an incomplete pair stops the script before it changes the cluster.

### Modified Capabilities

None.

## Impact

- **Chart:** `charts/templates/kb-sync-cronjob.yaml`, `charts/templates/deployment.yaml` (the embeddings variables move into a shared template; the rendered set does not change) and `charts/templates/_helpers.tpl`. No new chart values.
- **Code:** `src/jobs/knowledge-git-sync-worker.ts` (exit status only; the summary's shape does not change).
- **Scripts:** `scripts/nlp-ms.nu`.
- **Tests:**
  - `tests/unit/helm/` (new KB-sync rendering test; `embeddings-env.test.ts` stays green);
  - `tests/unit/jobs/knowledge-git-sync-worker.test.ts`;
  - a new `tests/unit/scripts/` test for `nlp-ms.nu`;
  - `tests/integration/workflows/kb-gitknowledgesource-sync.test.ts` (a sync that ingests nothing leaves a failed Job).
- **Docs:** `docs/troubleshooting.md` (empty KB after a dev deploy; the failed hook).
- No REST path, MCP tool schema, response shape or chart value changes. No data migration. Production is unaffected unless it enables `knowledgeSync`, where a sync that ingests nothing now shows as a failed Job instead of a completed one.
