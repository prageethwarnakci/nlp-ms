## 1. Unit tests first (RED)

- [x] 1.1 `tests/unit/core/knowledge-ingest-conflict.test.ts`: unit cases of `narrowIngestConflict` and the changed `classifyIngestFailure` for both codes (fixed message, allow-listed fields only, wrong types left out, non-object error, idempotent) and the direct-mode result narrowing; confirm RED with `npx vitest run tests/unit/core/knowledge-ingest-conflict.test.ts`
- [x] 1.2 `tests/unit/core/knowledge-ingestion-job.test.ts`: the runner throws a conflict error with the fixed message and only the allow-listed details when the worker's error has a huge, multi-line, credential-shaped message and extra fields; replace the case that expects the bounded worker message and the raw details
- [x] 1.3 A REST-level unit file (tests/unit/interfaces/knowledge-ingest-conflict-409.test.ts, over the shared tests/unit/interfaces/helpers/rest-router-harness.ts): a real `RestApiRouter` and the real `handleManageKnowledgeTool` over a faked cluster (job mode) and a faked core (direct mode): the 409 body and the MCP error hold only the allow-listed bounded fields, for both codes; a normal conflict keeps status, code and keys; a non-conflict worker failure and a failed pod are unchanged

## 2. Implementation

- [x] 2.1 `src/core/knowledge-ingest-conflict.ts`: `INGEST_CONFLICT_MESSAGES`, `narrowIngestConflict`, `narrowIngestConflictResult`; `classifyIngestFailure` uses it for a conflict
- [x] 2.2 `src/core/knowledge-ingestion-job.ts`: the conflict branch throws `KnowledgeIngestionConflictError` from the narrowed payload
- [x] 2.3 `src/tools/manage-knowledge.ts`: the direct-mode ingest return and the job-mode conflict branch are narrowed; the conflict log line carries the code and the narrowed details
- [x] 2.4 Confirm GREEN with the same scoped commands; `npx tsc --noEmit`, eslint on the changed files, `npm run typecheck:tests` at or below 74

## 3. Specs, docs, changelog

- [x] 3.1 Sync the deltas to `openspec/specs/knowledge-ingest-concurrency/spec.md` and `openspec/specs/knowledge-ingestion-job-wait/spec.md`; `openspec validate bound-kb-ingest-conflict-409-payload --strict`
- [x] 3.2 Update `docs/knowledge-restful-api.md`, `docs/troubleshooting.md` and `docs/knowledge-ingestion-architecture.md`: remove the "until #480" notes, describe the payload
- [x] 3.3 Add `changelog.d/480-narrow-kb-ingest-conflict-409-payload.breaking.md`

## 4. Verification

- [x] 4.1 List every integration test and helper that reads the conflict payload (in the PR and the report) for a tester; no integration test is edited here
- [x] 4.2 Scoped unit runs: `knowledge-ingestion-job`, `knowledge-ingest-conflict`, `manage-knowledge`, the new REST-level file, `tests/unit/docs`
