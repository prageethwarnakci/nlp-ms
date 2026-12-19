Execution order (one session, one worktree; targeted test runs only, each file on its own, never the full unit or integration suites; tests are written and seen RED before any implementation file is edited):

- Group 2 (tests, RED) before group 3 (implementation) before group 4 (docs) and group 5 (verification), then group 6 (review and pull request). In group 2 the new exports exist only as stubs that page nothing (`queryPage` and `queryKnowledgeChunksPage` answer like a plugin without paging), so each test fails on its own assertion and not on a missing import.

## 1. Setup

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-266-sweep-paging` on branch `agent/dispatch-issue-266-sweep-paging`, based on `main` at `3dcbfb70` (the merge of #262), clean `git status`, root and plugin dependencies installed (`npm ci` in both), `.agent-reviews` linked (`scripts/link-agent-reviews.sh`)
- [x] 1.2 Qdrant's scroll cursor measured on a throwaway `qdrant/qdrant:v1.15.5` container through the plugin's locked client (1.18.0): order, inclusive `offset`, `next_page_offset` on the last page, `offset: null`, a cursor point retired between pages, malformed offsets (design Context)
- [x] 1.3 `openspec validate page-the-cutover-reconciler-scan --strict` passes before any implementation starts

## 2. Tests first (RED)

- [x] 2.1 Stubs so the tests compile: `queryPage` in `packages/agentic-tools/src/qdrant/operations.ts` (returns no points and `nextOffset: null`), `queryKnowledgeChunksPage` in `src/core/knowledge-ingestion.ts` (delegates to `queryKnowledgeChunks` and returns `nextOffset: undefined`), the `scanPages` summary field and the `maxScanPages` option on `reconcileKnowledgeBase` (accepted, unused)
- [x] 2.2 Plugin `tests/unit/vector-tools.test.ts`: no `offset` calls `query` as before and returns no `nextOffset`; `offset: null` and a string or integer cursor call `queryPage` and return the same bare `data` array plus `nextOffset`; `nextOffset: null` passes through; a wrong `offset` (boolean, object, negative, fraction, empty string) is a tool error that names `offset` and calls nothing; a `queryPage` failure is a tool error; the schema declares `offset` and `required` is unchanged
- [x] 2.3 Plugin `tests/unit/qdrant-operations.test.ts`: `queryPage` scrolls with the filter, limit, payload and no vector, sends `offset` only for a cursor, returns `next_page_offset` as `nextOffset` (string and integer), maps a missing or null one to `null`, rejects one that is not a point id; `query` still sends no `offset`
- [x] 2.4 `tests/unit/core/_helpers/knowledge-store-fake.ts`: a `vector_query` with an `offset` key pages as Qdrant does (id order, inclusive offset, `nextOffset` the next page's first id or `null`); without it, unchanged; `paging('none')` (an old plugin: ignores `offset`, no `nextOffset`) and `paging('ignores-offset')` (returns a cursor but always page 1); the query record carries `offset` only when sent
- [x] 2.5 `tests/unit/core/knowledge-cutover-reconciler.test.ts`: version 1 and version 2 of one uri on different pages converge (pages asserted; per-uri reads carry no `offset`); several uris over several pages including one only on the last page; a full page with a working plugin is not truncated; an old plugin gives one request, the page used, truncated when full, a warning; a plugin that ignores `offset` gives two requests, the repeated page unused (a uri only on it is not reconciled), truncated, a warning; a scripted plugin that repeats a cursor stops; a scripted endless plugin stops at exactly 100 pages by default; a smaller `maxScanPages` stops at that page and still reconciles what it saw; a chunk retired between two pages; a failed second page fails the sweep and writes nothing; the existing full-page test moves to `paging('none')` unchanged in its assertions and the request assertion gains `offset: null`
- [x] 2.6 `tests/unit/jobs/knowledge-reconcile-worker.test.ts`: the truncated-scan case runs against `paging('none')`; the summary line and the closing log carry `scanPages`
- [x] 2.7 Run each changed test file alone and record RED for the right reason (an assertion, not a missing import): plugin `vector-tools` 11 failed / 86 passed, `qdrant-operations` 5 / 48; `knowledge-cutover-reconciler` 15 / 26; `knowledge-reconcile-worker` 1 / 18

## 3. Implementation

- [x] 3.1 Plugin: `PointId`, `QueryPageOptions`, `QueryPage` types; `queryPage` in `operations.ts` (`query` unchanged); `vector_query` takes `offset` (validated by type, the schema and description updated) and returns `nextOffset` beside `data` only when `offset` was sent; `QdrantToolResult` gains an optional `nextOffset`; verify 2.2 and 2.3 GREEN; plugin `npm run build` (tsc) clean
- [x] 3.2 `src/core/knowledge-ingestion.ts`: `queryKnowledgeChunksPage` sharing one private response helper with `queryKnowledgeChunks` (unchanged behavior); `nextOffset` `undefined` when the result has no usable one; a missing collection is `{ chunks: [], nextOffset: null }`
- [x] 3.3 `src/core/knowledge-cutover-reconciler.ts`: the paged scan (group across all pages, the stops of design D4, one warning per stop), `scanPages`, `maxScanPages`, the corrected `DEFAULT_SCAN_LIMIT` comment; `src/jobs/knowledge-reconcile-worker.ts` logs `scanPages`; verify 2.5 and 2.6 GREEN
- [x] 3.4 Mutation checks: remove or weaken each stop of design D4 and the cross-page grouping in turn, and the plugin's opt-in and type check; each must turn a test RED; restore (15 mutants, 15 killed; the naive "loop until a short page" mutant spins against an old plugin until the test worker runs out of heap)
- [x] 3.5 The existing `knowledge-ingestion*.test.ts` files, `manage-knowledge.test.ts` and the plugin's `vector-tools.test.ts` and `qdrant-operations.test.ts`, each run alone, pass

## 4. Documentation and changelog

- [x] 4.1 `docs/knowledge-ingestion-architecture.md`: the summary table (`scanPages`, `scanTruncated`), the "One scroll page" and "Deploy order" limits replaced by the paged scan and its stops
- [x] 4.2 `docs/troubleshooting.md`: the `scanTruncated` row and the example output refreshed by running the worker's own code again against an in-memory stand-in for the plugin, as the original example was made
- [x] 4.3 `changelog.d/266-page-the-cutover-reconciler-scan.feature.md`

## 5. Verification

- [x] 5.1 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` at or below its baseline (78); plugin `npm run build` clean
- [x] 5.2 `openspec validate page-the-cutover-reconciler-scan --strict`

## 6. Review and pull request

- [x] 6.1 Commit on the branch, push, open the PR (`feat(knowledge): ...`, body `Closes #266`) and the Cross-Agent Review request (`type: code`) together; run the reviewer (`codex exec`, falling back to the `reviewer` subagent); fix findings until the review is terminal (PR #268; Codex `gpt-5.6-terra` (medium) found CR-001, a malformed `next_page_offset` passed on as a cursor, and CR-002, an empty page with a cursor followed; both fixed test-first, `page-empty` and the shared `isPointId`; RESOLVED by Codex, APPROVE)
- [x] 6.2 CI: report the result; from the `intent-edge-cases` job's pod logs, whether the reconciler CronJob ran with this change and what it printed (CI on `4cb2be69` all green. The CronJob's output cannot be seen from a green run: `capture_nlp_ms_pod_log` uploads the pod log only when a test fails. Instead, the built worker ran against real `qdrant/qdrant:v1.15.5` with 20,006 chunks: three pages and the split uri converged with this plugin, and one page, `paging-unsupported` and exit 0 with `main`'s plugin. Recorded on the PR.)
- [x] 6.3 Save the Engram decision `architecture/vector-query-paging-contract` (status `proposed`)
