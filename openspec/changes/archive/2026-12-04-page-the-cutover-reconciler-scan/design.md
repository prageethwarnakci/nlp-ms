## Context

See proposal.md for the motivation (GitHub issue #266). Line numbers are from `main` at `3dcbfb70` (the merge of #262) and were read, not run, except where a run is stated.

**The scan today.** `reconcileKnowledgeBase` (`src/core/knowledge-cutover-reconciler.ts:333-391`) makes one `queryKnowledgeChunks` call (`:341-346`) with the filter `must_not lifecycleState = retired` and `DEFAULT_SCAN_LIMIT = 10000` (`:38`; the comment on `:37` says this is "the default of the plugin's `vector_list`", but the call is `vector_query` with an explicit limit). A full page sets `scanTruncated` (`:353-359`). The chunks are then grouped into a `Map<uri, Set<version>>` (`:361-366`), the uris with two or more versions are the suspects (`:367-370`), and each suspect is reconciled from a fresh per-uri read (`:372-375`, `reconcileKnowledgeUri`). `queryKnowledgeChunks` (`src/core/knowledge-ingestion.ts:54-94`) is the one place a `vector_query` response is read; it returns `result.data` as an array and maps a missing collection to `[]`. `queryChunksByUri` (`:101-107`) is that call with the uri filter and `URI_QUERY_LIMIT = 10000` (`:44`).

**The plugin today.** `vector_query` (`packages/agentic-tools/src/tools/vector.ts:203-252`) takes `collection`, `filter` and `limit` (default 100) and returns `qdrantSuccessResult(results, message)`, that is `{ success, data: [...], message }` (`src/tools/qdrant-base.ts:13-18`, `:84-86`). It calls `query` (`src/qdrant/operations.ts:178-197`), one `client.scroll` with `filter`, `limit`, `with_payload: true`, `with_vector: false`, and maps the points; Qdrant's `next_page_offset` is dropped. `vector_list` (`vector.ts:346-394`, `operations.ts:283-313`) is the same scroll with an optional filter, a default limit of 10000 and a collection-existence check that throws its own message. The invoke hook passes the handler's return value through unchanged as `result` (`src/hooks/invoke.ts:39-45`), and the server sends `args` as JSON without checking them against the tool's `inputSchema` (`src/core/plugin-client.ts:91-120`, `:148-154`), so a plugin ignores an input it does not know, and a field added to a result reaches the server as a field of `result`. The AI tool executor hands an agent only `result.data` (`src/core/plugin-manager.ts:510-519`).

**Who reads `vector_query` and `vector_list`.** Six call sites besides the plugin's own tests, every one reading `result.data` as an array and none sending an offset: `vector_query` at `src/core/knowledge-ingestion.ts:61`, `src/tools/manage-knowledge.ts:702`, `src/core/base-vector-service.ts:394`, `src/interfaces/rest-api.ts:864` and `:952`; `vector_list` at `src/tools/manage-knowledge.ts:503` and `src/core/base-vector-service.ts:413`.

**What Qdrant's scroll does at the pinned version (run, 2026-12-02).** The chart pins `qdrant/qdrant:v1.15.5` (`charts/values.yaml:284-285`) and the plugin locks `@qdrant/js-client-rest` 1.18.0 (`packages/agentic-tools/package-lock.json:549-550`), whose `scroll` passes `offset` and returns the server's `result`, including `next_page_offset` (`dist/esm/qdrant-client.js:336-350`; types: `ScrollRequest.offset` and `ScrollResult.next_page_offset` are `ExtendedPointId = number | string`). A throwaway `qdrant/qdrant:v1.15.5` container, 30 points with UUID ids (3 retired), driven through that client with the sweep's filter:
- Points come back in ascending id order; page 1 of `limit: 10` was exactly the first 10 matching ids sorted as strings.
- `next_page_offset` was the id of the 11th matching point, and a scroll with `offset` set to it returned that point first: the offset is **inclusive**, and consecutive pages share no point. Three pages (10, 10, 7) covered all 27 matching points without a duplicate.
- The last page answered `next_page_offset: null`; so did a single page whose `limit` was exactly the number of matching points (no empty extra page).
- `offset: null` returned the first page.
- Retiring the cursor point between two pages did not break the continuation: the next page started at the next matching id.
- An offset id that no point has works as a lower bound. `offset` values `"not-a-uuid"`, `-1` and `1.5` were rejected with HTTP 400 ("not a valid point ID, valid values are either an unsigned integer or a UUID").

The plugin runs one replica (`charts/templates/plugin-deployment.yaml:23`) and talks to one Qdrant; nothing above depends on it.

## Goals / Non-Goals

**Goals:**
- The sweep reaches every non-retired chunk of the knowledge base, so every uri with two non-retired versions is reconciled, wherever its chunks fall.
- The plugin change is additive: a caller that does not use it gets the same result as before, from the same code path; an old server and a new plugin, or a new server and an old plugin, both work.
- The paged loop always ends, whatever the plugin answers, and never acts on a page that is not a real next page.
- Bounded memory and run time, stated.

**Non-Goals:**
- Changing what the reconciler retires, its safety rules, the per-uri read or its cap (`URI_QUERY_LIMIT`; GitHub issue #264).
- Paging any other caller of `vector_query`, or `vector_list` (D1, alternative E).
- Any REST path, request body, MCP tool schema or chart change.
- Retention of retired versions (still the reconciler design's Open Question 1).

## Decisions

### D1: Page with Qdrant's own scroll cursor, through an optional `offset` on `vector_query`

The sweep needs to read the whole set of non-retired chunks in bounded pieces. The options:

| | **A. Optional `offset` on `vector_query`, returning Qdrant's cursor (chosen)** | B. Narrow the filter (no plugin change) | C. Server-derived cursor (last id of the page) | D. Numeric skip | E. Also on `vector_list` | F. A new `vector_scroll` tool |
|---|---|---|---|---|---|---|
| Covers every chunk exactly once | **Yes**, verified on v1.15.5 | Not with any field the payload has (below) | Yes, with a duplicate point per page | Not under concurrent writes | as A | as A |
| Plugin change | One optional input, one result field | None | Same input as A | Re-scroll from the start per page | Two tools changed | A new tool |
| Qdrant knowledge in `src/` | None (the cursor is opaque) | Field semantics only | Id order and inclusivity | None | None | None |
| Cost per page | One scroll | Several scrolls per window, unindexed range | One scroll | O(n) per page, O(n²) per sweep | as A | as A |

- **B, narrow the filter (issue #266 lists it as not examined; examined here and rejected).** The scan's filter can only use payload fields, and none partitions the collection into pieces that are bounded, disjoint and together complete:
  - *Exclude the uris already seen* (`must_not uri match any [...]`). Scroll order is point-id order (measured above) and a chunk id is `uuidv5("<uri>#v<version>#<chunkIndex>")` (`packages/agentic-tools/src/tools/knowledge.ts:73-75`), so the chunks of one uri are spread over the whole id range and nearly every uri on a page is only partly on it. Excluding it hides its other versions, which is exactly the cross-page case this change exists for; and the exclusion list, sent on every request, grows with the number of uris.
  - *Windows on `ingestedAt`* (a datetime range). It is not indexed (the knowledge collection's keyword indexes are `domain`, `scope`, `service`, `trustLevel`, `lifecycleState`, `operations.ts:460`), so every window is a full scan; a window that returns a full page must be split and split again, and every chunk of one ingest has the same `ingestedAt` (set once per ingest call), so a burst cannot be split below one timestamp; chunks with a missing or unparsable `ingestedAt` fall outside every window and need an unbounded query of their own. It ends with its own truncation case and several times the reads.
  - *Windows on `version` or `chunkIndex`* (integer ranges). Skewed: most uris have versions 1 to a few, and every version has a chunk 0, so one value alone can exceed a page.
  - Qdrant has no filter on a range of point ids (`has_id` takes a list), and the payload has no hash field to split on.
- **C, derive the cursor in the server** (pass the last id of a page as the next `offset` and drop the point that comes back twice). It still needs the plugin to accept an offset, so it is not plugin-free, and it puts Qdrant's id order and offset inclusivity into `src/`, against the MCP-vs-plugin boundary. `next_page_offset` is Qdrant's own answer to "where does the next page start".
- **D, a numeric skip.** Qdrant's scroll has no skip; the plugin would re-read from the start for every page, quadratic in the collection size, and a write between two pages shifts every later page.
- **E, `vector_list` as well.** Nothing needs it: its two callers (`manage-knowledge.ts:503`, `base-vector-service.ts:413`) read one page on purpose, and it differs from `vector_query` only by an optional filter and a collection check. A second paged tool doubles the contract and its tests for no user; it can be added later the same way.
- **F, a new tool.** It would make an old plugin answer `UNKNOWN_TOOL` (an explicit signal), but it duplicates `vector_query`, adds a tool to the plugin's `describe` list and to any agent tool list built from it, and the server still needs a fallback to `vector_query`. D3 gets an equally explicit signal from the absence of `nextOffset`.
- Raising the limit instead is not paging: one response of 100000 payloads (each carries the chunk text) through the plugin's JSON hop, and still a cap.

**Chosen: A.** The input is named `offset`, as Qdrant names it, and is a point id: a UUID string or an unsigned integer (the plugin also accepts `null`, D2). The plugin checks only its type (a present `offset` that is not `null`, a non-empty string or a non-negative safe integer is answered with a tool error, never ignored, as `vector_store` does for `ifAbsent`) and leaves the rest to Qdrant, whose 400 for a malformed id becomes the tool error. `query` in `operations.ts` stays as it is; a new `queryPage` makes the paged scroll and returns `{ points, nextOffset }`, where a `next_page_offset` that is neither a point id nor null/absent is an error, not "no more pages", so a surprising answer cannot end a scan silently.

### D2: The response shape: `nextOffset` beside `data`, only when the request carries `offset`

Today `result.data` is a bare array and six call sites plus every deployed server read it that way, so `data` does not change. The cursor goes beside it: `{ success: true, data: [...], message, nextOffset }`. It is returned **only when the request carries an `offset` key**, with `offset: null` meaning "the first page, and tell me where the next one starts" (Qdrant's own scroll reads `offset: null` as the start, measured above). A request without `offset` takes the unchanged `query` path and gets a byte-identical result; no current caller sends `offset`. `nextOffset` is `null` when there is no next page.

Why opt-in rather than always adding `nextOffset`: always adding it is also additive, but it changes the result of every existing caller, and the absence of the key is what tells a new server it is talking to an old plugin (D4) either way. Opting in costs one documented convention (`null` on the first page) and keeps every non-paging result exactly as it is.

The tool's `inputSchema` declares `offset` as `type: ['string', 'integer', 'null']` with a description of the convention; no existing input or `required` entry changes.

### D3: The sweep reads every page, groups across all of them, then reconciles

`queryKnowledgeChunksPage(filter, limit, offset, …)` in `knowledge-ingestion.ts` sends `offset` and returns `{ chunks, nextOffset }`, where `nextOffset` is `undefined` when the result has no usable `nextOffset` (an old plugin, or a value that is not a point id or `null`). A point id is the same on both sides of the plugin: a non-empty string or a non-negative safe integer (an integer past 2^53 has already been rounded by JSON and would name another point). The plugin applies it to the `offset` it accepts and to the `next_page_offset` it passes on (one predicate, `packages/agentic-tools/src/qdrant/point-id.ts`, in a module of its own so tests that mock the Qdrant operations keep the real check); a `next_page_offset` that fails it is a tool error (Cross-Agent Review CR-001), and the server reads one that reaches it anyway as no continuation. It shares the response handling of `queryKnowledgeChunks` (one private helper), so the error messages and the missing-collection answer are the same; a missing collection is `{ chunks: [], nextOffset: null }`, an empty knowledge base and a finished scan. `queryKnowledgeChunks` and `queryChunksByUri` do not change: the per-uri read stays one page with its cap.

`reconcileKnowledgeBase` loops: page 1 with `offset: null`, then each `nextOffset`, until `nextOffset` is `null` or a stop of D4. Each page is folded into two structures and dropped: `firstVersionByUri: Map<uri, version>` (the first version seen for each uri) and `suspects: Set<uri>` (uris for which a second version was seen). Only after the last page are the suspects reconciled, in the same order and the same way as today. A uri whose version 1 is on page 1 and version 2 on page 2 is therefore a suspect; a loop that reconciled per page would see one version on each page and miss it, which is the case a test pins.

**Memory bound.** At any time the sweep holds one page of chunks (at most the page size, 10000, with their payloads, as today's single page does), the ids of the page before it (at most 10000 strings, D4), one cursor per page followed (at most 100), and one entry per distinct uri seen plus one per suspect. The per-uri map is bounded by the number of chunks read, at most page size × page limit = 1,000,000; at the reconciler design's reference of about 13 chunks per 10 KB document that is about 77,000 entries, a few megabytes. Run time is bounded by the page limit: at most 100 scroll calls before any per-uri work.

Consistency is that of today's single page, per page: a chunk written between two pages below the cursor is not seen until the next run, and a chunk retired after its page was read still counts in the grouping. Neither can cause a wrong retire, because every suspect is planned from a fresh per-uri read (reconciler design D5 step 3); the cost is a repair one run later. Measured above: retiring the cursor point between two pages does not break the continuation.

### D4: Deploy skew is the failure to design for: the loop always ends, and never uses a page that is not a next page

A newer server calling an older plugin is the case that would spin a loop that runs "until a short page": the old plugin ignores `offset` and returns page 1 on every request. The loop does not depend on page length at all, and it stops on any of these, with `scanTruncated: true` and one warning naming the reason, `requestId`, the pages read and the chunks read:

1. **The plugin did not return `nextOffset`** (`paging-unsupported`). On page 1 this is an old plugin: the page is exactly today's single page (same filter, same limit, same answer), so it is used as today and the scan is truncated only if the page is full, with a warning that the plugin predates paging. No second request is ever made. On a later page (a plugin replaced by an older one during the sweep) the page is page 1 again and is **not used**.
2. **The page repeats chunks of the page before it** (`page-repeated`). Qdrant's pages are disjoint id ranges (measured), so a continuation that contains an id of the previous page is not a next page: it is not used. This catches a plugin that returns a cursor but ignores `offset`.
3. **An empty page names a next page** (`page-empty`), on any page, the first included. Qdrant's scroll fetches `limit + 1` points and names the extra one as `next_page_offset`, so a next page comes only with a full page: an empty page with a cursor is not a page, and the cursor it names could lead anywhere (the repeated-page check compares with an empty set and cannot catch what follows it). Its cursor is not followed. An empty page with `nextOffset: null` is the normal end (an empty knowledge base, or the last chunks retired between pages). Added after Cross-Agent Review CR-002.
4. **The plugin hands back a cursor the sweep already followed** (`cursor-repeated`), including the one it was just asked for: the next request would read a page already read, so it is not made.
5. **The page limit** (`page-limit`, 100 pages by default): after the last allowed page, if `nextOffset` is not `null`, no further request is made. This holds even against a plugin that invents a fresh page and cursor forever.

The pages read before a stop are used: what they show is as trustworthy as today's single page, and every suspect is still planned from a fresh per-uri read.

The other direction, **a newer plugin with an older server**: the older server never sends `offset`, so the plugin takes the unchanged `query` path and answers as before; nothing changes, and the sweep reports a full page as truncated as it does today. With both new, the sweep pages. Deploy order stays plugin-first (#255 D6, `guard-concurrent-kb-ingest-versions/design.md`), because then the server never meets a plugin without paging; with the server first, the sweep behaves as today (one page, the warning says why) until the plugin is updated.

### D5: `scanTruncated` keeps its meaning; the summary gains `scanPages`

`scanTruncated` still means "this run did not see the whole knowledge base, so uris beyond what it read were not reconciled", and still exits 0 with a warning (a rerun cannot change it). It is now reached only by a stop of D4, never by a full page with a working plugin. The summary gains `scanPages` (pages read) and the worker's closing log line carries it, so an operator can see that paging happened. `scannedChunks` counts the chunks of every page used. The scan's limit is now a page size (`scanLimit`, default 10000, unchanged), and a new `maxScanPages` option (default 100) is the page limit; both are function options for tests, not environment variables or chart values (no deployment needs another value today). The comment on `DEFAULT_SCAN_LIMIT` is corrected.

### D6: The reconciler's rules are untouched

The per-uri reconcile (`reconcileKnowledgeUri`), the plan, the grace rule, the re-check before each write, the capped per-uri read and the results are not changed; the scan only decides which uris reach them. A uri that was a suspect before is still one, and a uri beyond the first page now becomes one.

### D7: Tests: the stateful fake learns paging; no integration test

- **Plugin** (`packages/agentic-tools/tests/unit/`): `vector-tools.test.ts` (with `operations` mocked, as the file does today): no `offset` calls `query` exactly as before and the result has no `nextOffset`; `offset: null` and a cursor call `queryPage` and return `data` as the same bare array plus `nextOffset`; a wrong `offset` (boolean, object, negative, fraction, empty string) is a tool error and calls nothing; a Qdrant failure is a tool error; the schema declares `offset` and `required` is unchanged. `qdrant-operations.test.ts` (client mocked): `queryPage` sends `offset` only for a cursor, returns `next_page_offset` as `nextOffset`, maps a missing one to `null`, rejects one that is not a point id, and `query` still sends no `offset`.
- **Reconciler** (`tests/unit/core/knowledge-cutover-reconciler.test.ts`) on the stateful fake of #262 (`_helpers/knowledge-store-fake.ts`), extended, not copied: a request with an `offset` key gets Qdrant's paging as measured (id order, inclusive offset, `nextOffset` of the next page's first id or `null`); a request without it is answered as before; `fake.paging('none')` answers like an old plugin (ignores `offset`, no `nextOffset`) and `fake.paging('ignores-offset')` returns a cursor but always page 1. Cases: one uri's version 1 and version 2 on different pages is converged (the pages are asserted, and the per-uri reads are asserted to carry no `offset`); several uris over several pages, including one only on the last page; a full page with a working plugin is not truncated; the old plugin (one request, the page used, truncated when full, the warning); the plugin that ignores `offset` (two requests, the repeated page not used: a uri seen only on it is not reconciled); a scripted plugin that repeats a cursor; a scripted endless plugin stopped at exactly 100 pages; a smaller `maxScanPages`; a chunk retired between two pages; a missing collection; a failed second page fails the sweep and writes nothing. The existing sweep test that pinned a full page as truncated runs against `paging('none')`, where that is still the behavior, and the request assertion gains `offset: null`.
- **Worker** (`tests/unit/jobs/knowledge-reconcile-worker.test.ts`): the truncated-scan exit 0 case runs against `paging('none')`; the summary line has `scanPages`.
- Each fix is mutation-checked (the guard removed or weakened, the test must fail).

No integration test, as in the reconciler's design D9: a knowledge base above one page (10000 non-retired chunks) cannot be built in the shared Kind cluster in a reasonable time, and the state to repair cannot be made through a public API. The CronJob runs in CI's cluster on a small knowledge base (one page), which still exercises the new request against the real plugin and Qdrant.

## Risks / Trade-offs

- [Risk] A newer server meets an older plugin (deploy skew), which ignores `offset` and would return page 1 forever. → Mitigation: the loop does not continue on page length; an answer without `nextOffset` ends it after page 1 with today's behavior and a warning that names the cause (D4.1); the plugin deploys first (#255 D6). Tested with a fake that behaves like the old plugin.
- [Risk] A plugin that returns a cursor but does not honor it (a bug, or a partial upgrade). → Mitigation: a page that repeats an id of the page before it is not used and ends the scan (D4.2); a cursor followed twice is not followed again (D4.3); the page limit ends everything else (D4.4). Each stop is tested with a fake or scripted plugin.
- [Risk] A plugin rolled back or replaced during a sweep. → Mitigation: a continuation answered without `nextOffset` is page 1 again and is not used (D4.1); the run reports `scanTruncated` and the next run starts over.
- [Risk] A collection larger than the page limit (more than 1,000,000 non-retired chunks). → Mitigation: `scanTruncated` and the `page-limit` warning, as today's single page did at 10000; the limit is a function option and one constant if a deployment ever needs more.
- [Risk] Memory grows with the number of distinct uris. → Mitigation: one small entry per uri, one page of chunks at a time; bounded by the page limit (D3).
- [Risk] Writes during the scan: a chunk written below the cursor after its page is missed in this run. → Mitigation: the same staleness as today's single page; every action is planned from a fresh per-uri read, and the next run sees the chunk.
- [Risk] Qdrant changes its scroll semantics (order, inclusivity, the `null` end) in a later version. → Mitigation: the reconciler does not depend on order or inclusivity, only on `nextOffset` being "where to continue" and `null` being "done", which is the documented contract of `next_page_offset`; the repeated-page and cursor checks catch a continuation that is not one. The semantics were measured on the pinned v1.15.5.
- [Risk] The `offset: null` convention for the first page is easy to miss for a future caller. → Mitigation: it is in the tool's input description and the delta spec, and a caller that omits it simply gets today's single-page result.
- [Risk] Changing a capability defined in an unarchived change. → Mitigation: `reconcile-stuck-kb-cutover` is merged (#262) and must be archived before this change; the delta restates the whole requirement.

## Migration Plan

No data or schema migration. Deploy the plugin first, as for #255; the chart deploys both at one version. Rollback: reverting the server restores the single page; reverting the plugin makes a new server behave as with an old plugin (D4.1). Nothing is stored differently, so there is nothing to undo.

## Open Questions

1. Should `scanTruncated` alert? Unchanged from the reconciler design's Open Question 4; it is now a sign of a misbehaving or old plugin or a collection above 1,000,000 non-retired chunks, rarer and more significant than before.
2. Should other full scans use the same paging (for example `vector_list` in `base-vector-service.getAllData`)? Not needed by any current behavior; the same optional input would serve them.
