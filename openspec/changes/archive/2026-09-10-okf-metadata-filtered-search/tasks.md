## 1. Filter schema and validation (unit tests first)

- [x] 1.1 Write unit tests for a new `KnowledgeFilterSchema` (Zod, `.strict()`) covering every
      scenario in `specs/okf-metadata-filtered-search/spec.md`: valid single-value and set-valued
      matches on `domain`/`scope`/`service`/`trustLevel`/`lifecycleState`; valid `constraints.<key>`
      range objects (`gte`/`lte`/`gt`/`lt`, any combination); an unknown top-level field rejected; a
      malformed range value (non-numeric, unrecognized operator key) rejected; an empty `constraints:
      {}` accepted as valid-but-vacuous. Confirm RED before implementing. — `tests/unit/tools/
      knowledge-filter.test.ts`
- [x] 1.2 Implement `KnowledgeFilterSchema` and the exported `KnowledgeFilter` type in a new
      co-located module `src/tools/knowledge-filter.ts` (manage-knowledge.ts was already 928 lines).
      Implement `KnowledgeFilterValidationError extends Error` mirroring `FrontmatterParseError`'s
      pattern (`src/core/frontmatter.ts:50`). Re-run 1.1's tests, confirm GREEN.

## 2. Qdrant filter-clause translation (unit tests first)

- [x] 2.1 Write unit tests for `buildOkfFilterClauses(filter: KnowledgeFilter)`: given each field
      type, assert the exact `must`/`must_not` clause shapes produced (single match, set match via
      `match.any`, range clause on `constraints.<key>`, combined multi-predicate AND, and the default
      `must_not` retired-exclusion clause appearing only when `lifecycleState` is omitted from the
      input). Confirm RED before implementing.
- [x] 2.2 Implement `buildOkfFilterClauses()` per Decision 2 and Decision 4 of `design.md`. Re-run
      2.1's tests, confirm GREEN. 16/16 tests passing in `knowledge-filter.test.ts`.
- [x] 2.3 Verify the locked `@qdrant/js-client-rest@1.16.2` (per `package-lock.json:1966-1968`)
      actually accepts the constructed `range`-clause shape: installed the worktree's dependencies
      and inspected `node_modules/@qdrant/js-client-rest/dist/types/openapi/generated_schema.d.ts` —
      confirmed `FieldCondition.range?: RangeInterface` and `Range: { lt?, gt?, gte?, lte?: number }`
      exist at the installed `1.16.2` (lines ~1223-1281), matching our clause shape exactly.

## 3. searchKnowledgeBase integration (unit tests first)

- [x] 3.1 Write unit tests extending `src/tools/manage-knowledge.ts`'s existing `searchKnowledgeBase`
      coverage: a `metadataFilter` option builds a Qdrant `filter` combining correctly with an
      existing `uriFilter` when both are given (both go in the same `must` array without clobbering
      each other); an invalid `metadataFilter` throws `KnowledgeFilterValidationError` before the
      plugin tool (`invokePluginTool`) is ever called (assert the mock was not invoked). Note: the
      default retired-exclusion `must_not` (Decision 4) applies to *every* search regardless of
      whether `metadataFilter` is passed, per the capability spec's "default retrieval" requirement
      — confirmed no existing test asserted `filter === undefined`, so this is not a regression.
      Confirm RED before implementing. — `tests/unit/tools/manage-knowledge-search-filter.test.ts`
- [x] 3.2 Add `metadataFilter?: KnowledgeFilter` to `searchKnowledgeBase()`'s options type and wire
      validation + `buildOkfFilterClauses()` into its existing filter-building logic
      (`manage-knowledge.ts:293-306`). Re-run 3.1's tests, confirm GREEN. Also ran the full
      `manage-knowledge`/`knowledge-ask`/`intent-resolution` unit suites (398 tests) — all green, no
      regressions from the filter object now always being present.
- [x] 3.3 Delete the dead, zero-importer duplicate `searchKnowledgeBase()` in
      `src/core/knowledge-ingestion.ts:377-435` (and its `SearchKnowledgeBaseInput`/
      `SearchKnowledgeBaseResult` types, plus the now-unused `KnowledgeSearchResultItem` import and
      `DEFAULT_SEARCH_LIMIT` constant) — confirmed unused by grep before removal. `npm run test:unit
      -- knowledge-ingestion` (33/33) and `npx tsc --noEmit` both pass after removal.

## 4. intent-resolution.ts filter plumbing (unit tests first)

**Revised after design review (CR-002), then further revised during implementation:** neither KB
lookup call site has a domain signal available before it searches, AND (found during
implementation) neither has an actual caller that could populate an added filter parameter today —
`kbSearchExecutor`'s only caller is the AI tool loop, whose tool schema exposes only `query`, and the
four-way search's enclosing function (`intentRegexResolution()`, exported, used across dozens of
test files) would gain an unused parameter for zero behavioral benefit. **Conclusion: no production
code change at either call site in this milestone** — see design.md Decision 5's "Further revised
during implementation" note. Task 4 is a regression test only.

- [x] 4.1 Add a regression test confirming both KB lookup call sites (`intent-resolution.ts:~353`,
      `~3172-3178`) are unaffected by Task 3's change to `searchKnowledgeBase()` — in particular, that
      the default retired-exclusion `must_not` Task 3 now applies to every search doesn't change these
      call sites' observable behavior (no `lifecycleState: retired` documents exist in the KB today,
      per design.md's Context). — `tests/unit/tools/intent-resolution-kb-search-filter-regression.test.ts`
- [x] 4.2 (No production code change — see revised scope above.) Confirmed via 4.1 that
      `intent-resolution.ts` requires no edits for this milestone.

## 5. askQueries / REST filter threading (unit + integration tests)

- [x] 5.1 Write unit tests confirming `KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA`
      (`src/tools/knowledge-ask.ts:36-40`) and `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA`
      (`src/tools/manage-knowledge.ts:40-78`) accept an optional `metadataFilter` field validated by
      the shared `KnowledgeFilterSchema` from Task 1, and that omitting it is still valid (backward
      compatibility) — `tests/unit/tools/knowledge-filter-schema-threading.test.ts`. **Correction
      found during implementation:** `KnowledgeAskBodySchema` (`src/interfaces/routes/index.ts:
      83-96`, the schema actually bound to the `POST /api/v1/nlp/queries` route at
      `routes/index.ts:159-169` per CR-001's fix) is referenced ONLY in the route table for OpenAPI
      documentation — `rest-api.ts:1963`'s `handleKnowledgeAsk` destructures the raw request body
      directly with no `.parse()`/`.safeParse()` call anywhere. The real, shared REST+MCP validation
      boundary is `handleKnowledgeAskTool()` — covered by new tests in `knowledge-ask.test.ts`
      instead (an invalid `metadataFilter` returns `{success:false, error:{code:'INVALID_FILTER'}}`
      before the AI/search is invoked). Confirmed RED before implementing.
- [x] 5.2 Added the additive `metadataFilter` field to `KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA`,
      `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA`, and (for OpenAPI documentation accuracy only, not
      enforcement — see 5.1's correction) `KnowledgeAskBodySchema`, all importing the shared
      `KnowledgeFilterSchema` (design.md's schema-drift mitigation). Added validation via
      `validateKnowledgeFilter()` inside `handleKnowledgeAskTool` (the real boundary), and threaded
      `metadataFilter` through `handleSearchOperation` (manage-knowledge.ts) and `handleKnowledgeAsk`
      (`rest-api.ts:1963-2010`) to `searchKnowledgeBase`. Re-ran 5.1's tests, confirmed GREEN
      (48/48 across 5 test files); `npx tsc --noEmit` clean.
- [x] 5.2b Deleted the dead, zero-importer `KnowledgeAskRequestSchema`/`KnowledgeAskRequest`
      (`src/interfaces/schemas/knowledge.ts:131-137`) and its re-exports in
      `src/interfaces/schemas/index.ts` — confirmed unused by grep before removal, same rationale as
      Task 3.3. `npx tsc --noEmit` clean after removal.
- [x] 5.3 Added a "Metadata-Filtered Search (Milestone 4)" describe block to
      `tests/integration/tools/manage-knowledge.test.ts`: (1) ingests a matching- and a
      non-matching-domain document, issues `askQueries` with a `domain` `metadataFilter`, asserts
      `response.data.sources` contains the matching URI and excludes the non-matching one; (2) an
      invalid `metadataFilter` (`{owner: 'team-a'}`) returns `{success:false, error:{code:
      'INVALID_FILTER'}}`, not a 500. **Not executable in this session** — no Kind/Kubernetes cluster
      or `kubeconfig-test.yaml` available; confirmed the file compiles and collects cleanly under
      `vitest.integration.config.ts` (fails only on the expected `ENOENT` for the missing kubeconfig,
      no syntax/type errors). Needs CI (`workflow_dispatch`, per this repo's documented path for "local
      cluster unavailable") or a real dev/test cluster to actually confirm RED→GREEN.
- [x] 5.4 (Blocked in this session — see 5.3. To run once a cluster is available:
      `npm run test:integration -- manage-knowledge --skip-cluster`, per this repo's Test Execution
      Rules — never the full suite.)

## 6. Integration verification

- [x] 6.1 Added an integration test to the same "Metadata-Filtered Search (Milestone 4)" describe
      block: ingests a document, directly overwrites its Qdrant `lifecycleState` payload to
      `"retired"` via a new `setLifecycleStateByUri()` test helper (kubectl-exec into the nlp-ms pod,
      Qdrant's `/points/payload` REST endpoint — since Milestone 6's update mechanism doesn't exist
      yet), confirms a default (no `lifecycleState` filter) `askQueries` call excludes it from
      `sources`, and confirms an explicit `metadataFilter: { lifecycleState: 'retired' }` call
      includes it. Same "not executable in this session" caveat as 5.3 — needs CI/a real cluster.
- [x] 6.2 Subsumed by Task 4.1's regression test (added there instead of duplicating here, since
      `intent-resolution.ts` received no production code change — see design.md Decision 5's
      "Further revised during implementation" note). Confirms both KB lookup call sites behave
      identically to today; the cross-domain KB pollution case behind the `limit: 40` workaround
      (`intent-resolution.ts:3154-3171`) is unaffected and `limit` is not reduced. A
      pre-classification-driven domain filter for these call sites remains a follow-up, not built or
      gated on here.

## 7. Documentation

- [x] 7.1 Added `changelog.d/okf-metadata-filtered-search.feature.md` describing the new structured
      metadata filter capability on `askQueries`/`/api/v1/nlp/queries`, explicitly noting that
      trust-level filtering carries no authorization guarantee, and that `resolveIntent`'s internal
      lookups don't auto-derive a filter in this milestone.
- [x] 7.2 Added a "Structured Metadata Filtering (PRD #108 Milestone 4)" section to
      `docs/knowledge-ingestion-architecture.md` (right after "Search Process") describing the filter
      contract, the default retired-exclusion, the authorization deferral, and the
      `resolveIntent`-plumbing gap, linking to the OpenSpec change's proposal/design docs.

## 8. Full-change verification

- [x] 8.1 Ran `npm run test:unit -- manage-knowledge intent-resolution knowledge-ask knowledge-filter
      knowledge-ingestion` together — 456 passed, 6 skipped (pre-existing skips, unrelated), 0
      failures, 28/29 test files. `npx tsc --noEmit -p .` clean. The targeted integration pattern from
      5.4 wasn't runnable locally (no cluster in that session), but PR #121's CI run
      (`integration-test (base-group-1)`, run 34466197815) executed the same
      `manage-knowledge.test.ts` suite — including this milestone's new "Metadata-Filtered Search"
      cases — against a real Kind/Qdrant cluster and **passed**.
- [x] 8.2 Manual dev-cluster curl verification was skipped as redundant: PR #121's CI run already
      exercised `askQueries` with a `metadataFilter` end-to-end (filtered results, the
      `INVALID_FILTER` negative case, and the retired-document default-exclusion) against a real
      cluster and passed — a manual curl repeat would confirm the same thing this real-infrastructure
      test run already established.
