## Why

The cutover reconciler of #242 (PR #262) finds the uris left with two active versions by reading the knowledge base's non-retired chunks in **one** page of at most 10000 (GitHub issue #266). Above that, the uris beyond the page are never reconciled, and they are the same ones on every run: the run reports `scanTruncated` and warns, but nothing can be done about it, because the plugin's `vector_query` takes no continuation. The reconciler's design recorded this as Risk 3 and Open Question 2 (`openspec/changes/reconcile-stuck-kb-cutover/design.md`, D5).

## What Changes

- **Plugin (additive):** `vector_query` of the `agentic-tools` plugin gains an optional `offset`: a Qdrant point id to continue a paged read from, or `null` for the first page. When a request carries `offset`, the result carries `nextOffset` beside `data`: the id to pass as `offset` for the next page, or `null` when there is no next page. These are Qdrant's own scroll cursor (`offset` and `next_page_offset`), checked against the pinned Qdrant v1.15.5. `data` stays the same bare array, and a request without `offset` gets exactly the result it gets today, from the same code. `vector_list` is not changed.
- **Reconciler:** the sweep reads page after page until the plugin says there is no next page, groups the chunks of **all** pages by uri, and only then reconciles the uris whose non-retired chunks span two versions, so a uri whose versions fall on different pages is found. It holds one page of chunks at a time plus one entry per distinct uri.
- **Deploy skew is designed for.** A plugin built before this change ignores `offset` and answers with no `nextOffset`; the sweep then uses that one page exactly as today (truncated if full, with a warning naming the cause) and never asks again. The loop also stops, with `scanTruncated` and a warning, when a continuation repeats chunks of the page before it, when the plugin hands back a cursor it already followed, and at a hard limit of 100 pages; a repeated page is never acted on. An older server never sends `offset`, so a newer plugin changes nothing for it.
- `scanTruncated` keeps its meaning: the scan did not cover the whole knowledge base in this run. It is now reached only by those stops, not by a full page. The summary gains `scanPages`. The wrong comment on `DEFAULT_SCAN_LIMIT` (it named `vector_list`) is corrected.
- Unchanged: what the reconciler retires and its safety rules, the per-uri read and its cap (`URI_QUERY_LIMIT`, GitHub issue #264), every REST path and body, every MCP tool schema, every other caller of `vector_query` and `vector_list`, the chart.

## Capabilities

### New Capabilities

- `vector-query-paging`: the optional continuation of the plugin's `vector_query` (the `offset` input, the `nextOffset` result field, what a caller that does not use it gets, and how a wrong `offset` is answered).

### Modified Capabilities

- `knowledge-cutover-reconciliation` (from the unarchived change `reconcile-stuck-kb-cutover`, merged in #262): the requirement "The sweep finds the uris that need reconciling and reports what it did" changes from one page to a paged scan with the stops above. That change must be archived before this one.

## Impact

- Code: `packages/agentic-tools/src/tools/vector.ts` (`vector_query`), `packages/agentic-tools/src/qdrant/operations.ts` (a new `queryPage`; `query` unchanged), `packages/agentic-tools/src/qdrant/types.ts`, `packages/agentic-tools/src/tools/qdrant-base.ts` (an optional `nextOffset` on the tool result type); `src/core/knowledge-ingestion.ts` (a paged `queryKnowledgeChunksPage` beside the unchanged `queryKnowledgeChunks`, sharing its response handling); `src/core/knowledge-cutover-reconciler.ts` (the paged scan); `src/jobs/knowledge-reconcile-worker.ts` (logs `scanPages`).
- Tests: the plugin's `tests/unit/vector-tools.test.ts` and `tests/unit/qdrant-operations.test.ts`; the reconciler's `tests/unit/core/knowledge-cutover-reconciler.test.ts` on the stateful fake `tests/unit/core/_helpers/knowledge-store-fake.ts`, which learns Qdrant's paging and an old plugin's behavior; `tests/unit/jobs/knowledge-reconcile-worker.test.ts`. No integration test (design D7).
- Docs: `docs/knowledge-ingestion-architecture.md`, `docs/troubleshooting.md`; changelog fragment `changelog.d/266-page-the-cutover-reconciler-scan.feature.md`.
- Interfaces: one optional plugin tool input and one result field, both additive. No REST, request body or MCP tool schema change.
- Operations: deploy the plugin first (the existing order of #255 D6). Either order is safe; with the server first, the sweep behaves as today until the plugin is updated.
