Execution order: one session, one worktree (`/home/prageeth/workspaces/nlp-ms-dispatch-issue-264-kb-unchanged-ingest`, branch `agent/dispatch-issue-264-kb-unchanged-ingest`, from `main` at `c6ca6fd0`, with `main` at `ca9a51da` merged in).

Rules:
- Run only the targeted test files, each on its own. Never run the full unit or integration suites.
- Write each test and see it RED before editing any implementation file.
- No local Kind cluster: the integration case is validated by the PR's CI run.

## 1. Measure (design Context)

- [x] 1.1 Measure what an identical re-ingest writes today, on the stateful fake: 6 writes, 3 embeddings, 2 reads; 3 points become 6.
- [x] 1.2 Check what the checksum covers and whether chunking is deterministic, with the real plugin chunker: 20 runs, one signature; a one-character edit changes one checksum.
- [x] 1.3 Record what each per-uri read caller does at the cap today. The table in design Context lists every caller.
- [x] 1.4 Check for a `force` flag: none in the MCP schema, the REST body or the Job.

## 2. Tests first (RED)

- [x] 2.1 Write `tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts` (new), covering:
  - unchanged and changed ingests, compared with the active version only, including `embeddingModel`;
  - the concurrent cases of design D6, on `interleave` and `hold`;
  - the cap for each caller, and the reconciler's skip;
  - the growth warning above and at the threshold.

  RED: 15 failed, 15 passed. The 15 that passed are change cases that already write today; they pin that the change keeps writing them.
- [x] 2.2 Extend the stateful fake's chunker so its checksum is `sha256(text)`, as the plugin's is (`tests/unit/core/_helpers/knowledge-store-fake.ts`).
- [x] 2.3 `tests/unit/jobs/knowledge-git-sync-worker.test.ts`: an unchanged file counts in `filesProcessed` and `filesUnchanged`. RED: 1 failed, 10 passed.
- [x] 2.4 `tests/unit/interfaces/knowledge-rest-api.test.ts`: `unchangedIngestFields`, and the schema keeps `unchanged` and `activeVersion`. RED: 1 failed, 24 passed.
- [x] 2.5 `tests/unit/core/knowledge-ingestion-job.test.ts`: the Job runner returns an unchanged success line as it is. This characterises existing behaviour, so it is GREEN on `main`: 93 passed.
- [x] 2.6 `tests/integration/tools/manage-knowledge.test.ts`: POST, PUT the same content (unchanged, one version), PUT changed content (version 2), then delete. CI only.

## 3. Implementation

- [x] 3.1 `queryChunksByUri` and `queryChunksByUriGuarded` throw `KnowledgeUriReadCappedError` at the cap unless `allowCapped`. Add `KNOWLEDGE_URI_READ_CAPPED` and `uriReadCappedResponse` (design D3).
- [x] 3.2 `deleteChunksByUri` reads again while a read is full, and stops on a point it already deleted. The MCP `deleteByUri` uses it, and its private copy is removed (design D3).
- [x] 3.3 Add `embeddingModel` to `buildChunkPayload` (design D2).
- [x] 3.4 `ingestKnowledgeDocument` adds:
  - the comparison with the active version, before `collection_initialize`, in every claim attempt;
  - the unchanged answer and its info log;
  - the growth warning on the first attempt's read;
  - the cap error in its catch (design D1, D3, D4).
- [x] 3.5 `listVersions` and rollback answer the cap error. The reconciler passes `allowCapped` at its three reads.
- [x] 3.6 Add the optional `unchanged` and `activeVersion` to `IngestResponse`, the REST ingest `data` and `KnowledgeIngestDataSchema`, and add `filesUnchanged` to the git-sync summary.
- [x] 3.7 Update the two integration assertions that pinned a second write of identical content, and the fixture-ensure comment (design "Tests whose assertions change").
- [x] 3.8 Verify GREEN, each file alone:
  - the new file 36/36. Two kinds of case were added after the first GREEN run:
    - that each cap refusal is one warning and not an error with a stack. It was seen RED before its fix, after the docs check run showed the stack.
    - review finding CR-001's two cases: stored object keys in another order, and a value whose stored JSON form differs. The code under them already existed, so each was seen to fail by reverting the code it pins.
  - `knowledge-git-sync-worker` 11/11;
  - `knowledge-rest-api` 25/25;
  - `knowledge-ingestion-job` 93/93.

  The existing files for the touched code, unchanged:
  - `knowledge-ingestion` 31;
  - `knowledge-ingestion-version-claim` 22;
  - `knowledge-ingestion-concurrent-version` 10;
  - `knowledge-lifecycle-interleavings` 35;
  - `knowledge-lifecycle-delete-interleavings` 19;
  - `knowledge-cutover-reconciler` 50;
  - `kb-reingest` 8;
  - `knowledge-deduplication` 9;
  - `knowledge-ingest-worker` 33;
  - `knowledge-reconcile-worker` 21;
  - `tools/manage-knowledge` 10;
  - `rest-api-knowledge-search-missing-query` 10.
- [x] 3.9 Mutation-check each fix: revert it, see its test fail, restore it. The outcomes are recorded in the PR.

## 4. Docs, checks and delivery

- [x] 4.1 `docs/knowledge-ingestion-architecture.md`: unchanged ingests, the read cap and the growth warning, citing code by symbol name. Stay clear of #330's sentence near the Qdrant 1.17 note.
- [x] 4.2 `docs/troubleshooting.md`: the growth warning, the cap error and what to do.
- [x] 4.3 Add the changelog fragment `changelog.d/skip-unchanged-kb-ingest-and-fail-at-cap.feature.md`.
- [x] 4.4 Run `openspec validate skip-unchanged-kb-ingest-and-fail-at-cap --strict`, then `tests/unit/docs/doc-code-paths.test.ts` and `tests/unit/openspec/cited-change-paths.test.ts`, each alone.
- [x] 4.5 Run `npm run build` and `npm run lint`, and check that `npm run typecheck:tests` stays at or below its baseline of 78.
- [x] 4.6 Save an Engram `architecture/kb-unchanged-ingest-and-uri-read-cap` record (status `proposed`).
- [x] 4.7 Open the PR (`Closes #264`) and the Cross-Agent Review request together. Resolve every finding, and record the CI result. (PR #337 opened with Closes #264 and merged as f3baf493 with all 20 checks passed; the review findings were not re-read at archive time.)
