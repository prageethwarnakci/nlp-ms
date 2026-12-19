## Why

On `main` at `e32173b0`, the case "Frontmatter Gate (Codex CR-006)" of `tests/integration/workflows/kb-gitknowledgesource-sync.test.ts` (GitHub #635) builds its own git-sync Job, and that Job can embed only through `OPENAI_API_KEY`. The case reads `EMBEDDINGS_PROVIDER`, `KNOWLEDGE_INGESTION_SECRET_NAME` and `KNOWLEDGE_INGESTION_OPENAI_KEY_NAME` off the live nlp-ms Deployment with `getDeployEnvValue` (lines 467 to 469), which reads an entry's `.value` and nothing else (lines 372 to 377), and gives the Job container two embeddings entries: `EMBEDDINGS_PROVIDER` and `OPENAI_API_KEY` as an optional `secretKeyRef` (lines 554 and 559 to 562). It gives no `EMBEDDINGS_BASE_URL`, no `CUSTOM_EMBEDDINGS_API_KEY`, no model and no dimensions.

The server and the real KB-sync pod are wired the other way. The chart renders their embeddings env from one definition, `nlp-ms.embeddingsEnv` (`charts/templates/_helpers.tpl:280-325`, included at `charts/templates/deployment.yaml:416` and `charts/templates/kb-sync-cronjob.yaml:55`), so both embed with the same provider, endpoint and Secret keys (OpenSpec change `kb-sync-embeddings-fallback`, GitHub #329). With `OPENAI_API_KEY` empty and `EMBEDDINGS_API_KEY` and `EMBEDDINGS_BASE_URL` set, the integration runner writes only the Secret key `custom-embeddings-api-key` and the chart value `ai.embeddings.baseURL` (`tests/integration/infrastructure/run-integration-tests.sh:1117-1125`), so the Secret has no `openai-api-key` key. The fixture's worker then looks for a key in `EMBEDDINGS_API_KEY` and `CUSTOM_EMBEDDINGS_API_KEY` (`src/core/embedding-service.ts:134-141`), finds none, is unavailable (`:158-161`) and throws `Embedding service not available` (`:398-401`).

The issue named this reading of the fixture and did not bisect it. It is confirmed on a cluster that uses the fallback (tasks.md 1.1 and 1.2): the case fails, the worker log of its Job holds `"error":"Embedding service not available"` for the file that has valid frontmatter, and the Job holds two of the server's four embeddings entries. The mirror CI, which runs native OpenAI, passed the same case before 23:40Z on 2026-12-17 (design.md, Context).

## What Changes

- `tests/integration/workflows/kb-gitknowledgesource-sync.test.ts`, the CR-006 case only: a helper `deployEmbeddingsEnv()` next to `getDeployEnvValue` returns the live nlp-ms Deployment's embeddings env entries as they are (a `value`, or a `valueFrom` Secret reference), chosen by the seven exact names that the chart's `nlp-ms.embeddingsEnv` renders, so that an entry only the server's `extraEnv` sets is not copied; the Job container gets them in place of its two hand-built entries, and the three reads that fed those entries go. A guard assertion fails the case, with a message, when the Deployment exposes no `EMBEDDINGS_PROVIDER`.
- `changelog.d/635-kb-sync-fixture-embeddings.misc.md`.
- Not breaking: no MCP tool schema, REST shape or other published contract changes.
- Not changed: `charts/`, `src/`, the "no embeddings credential" case (it pins `EMBEDDINGS_PROVIDER: 'openai'` and `OPENAI_API_KEY: ''` on purpose and keeps doing so), the runner, and every other test's fixture.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

(none)

This corrects a test fixture, not what the product does, so the change sets `skip_specs: true`.

## Impact

- One test file (the CR-006 case: a helper added, three reads and two Job entries replaced), and `changelog.d/635-kb-sync-fixture-embeddings.misc.md` (new).
- On a native-OpenAI cluster the Job keeps its two embeddings entries and gains one optional Secret reference, `CUSTOM_EMBEDDINGS_API_KEY`, which resolves to nothing when the Secret has no such key. On a fallback cluster it gains `EMBEDDINGS_BASE_URL` and `CUSTOM_EMBEDDINGS_API_KEY`, which is the fix.
- Which run covers which configuration: the mirror CI covers native OpenAI (its step sets `OPENAI_API_KEY`), the cluster run recorded in tasks.md covers the fallback, and no run covers `localEmbeddings.enabled`.
- Not covered: the fixed fixture against a native-OpenAI cluster before the mirror runs it. The session that made this change has no `OPENAI_API_KEY`, so no such cluster could be run; tasks.md 3.3 checks, from the rendered chart, the Job env that a native Deployment would give the fixture.
