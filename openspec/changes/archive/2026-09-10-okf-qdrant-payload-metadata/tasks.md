## 1. Qdrant payload index creation (unit tests first)

- [x] 1.1 Write unit tests for a new `ensureOkfFieldIndexes(collection)` function in
      `packages/agentic-tools/src/qdrant/operations.ts` (mirror the existing `ensureTextIndex()`
      test pattern): creates keyword indexes for `domain`/`scope`/`service`/`trustLevel`/
      `lifecycleState` when absent; is a no-op when already present (checks `payload_schema` first,
      same idempotency pattern as `ensureTextIndex()`). Confirm RED before implementing.
- [x] 1.2 Implement `ensureOkfFieldIndexes()`, call it from `initializeCollection()` alongside the
      existing `ensureTextIndex()` call (gated the same way — only for the knowledge-base collection,
      not unconditionally for every collection this plugin manages, if `initializeCollection()` is
      shared). Re-run 1.1's tests, confirm GREEN.

## 2. Payload field population in ingestKnowledgeDocument (unit tests first)

- [x] 2.1 Write unit tests in `tests/unit/core/knowledge-ingestion.test.ts` (extend the existing
      Milestone 2 coverage) per every scenario in
      `specs/okf-payload-metadata/spec.md`: full-frontmatter document gets all 6 first-class fields
      with correct values/types; a document missing an optional field (e.g. no `constraints`) omits
      that key entirely (not null); frontmatter-less content gets none of the 6 fields; the existing
      `metadata` object's shape/precedence is unchanged (extend, don't replace, the existing
      "caller-supplied metadata wins" test). Confirm RED before implementing.
- [x] 2.2 Implement the payload field population in `ingestKnowledgeDocument()`'s chunk-building loop
      (`src/core/knowledge-ingestion.ts`): add `domain`, `scope`, `service`, `trustLevel`,
      `lifecycleState`, `constraints` as top-level payload keys sourced from the validated
      `frontmatter` object only (never from caller-supplied `metadata`), each key present only when
      the corresponding frontmatter field was declared. Re-run 2.1's tests, confirm GREEN.

## 3. Integration verification (tester)

- [x] 3.1 Write/extend an integration test (likely `tests/integration/tools/manage-knowledge.test.ts`,
      check for the best existing home first) that ingests a document with full OKF frontmatter, then
      queries the Qdrant collection directly (via whatever plugin tool/interface this repo already
      uses for direct payload inspection in other tests — check precedent) and asserts the 6 new
      fields are present with correct values at the top level of the payload, not nested. Confirm RED
      before coder's implementation lands, GREEN after.
- [x] 3.2 Add a negative/boundary case: ingest frontmatter-less content, confirm its stored chunk
      payload has none of the 6 new fields (positive control for the schema-boundary requirement).
- [x] 3.3 Run only the targeted pattern (`npm run test:integration -- <pattern> --skip-cluster`), per
      this repo's Test Execution Rules — never the full suite.

## 4. Documentation

- [x] 4.1 Add a changelog fragment (`changelog.d/<slug>.feature.md`) describing the new first-class
      Qdrant payload fields — note explicitly that this does NOT yet add a search/filter API
      (Milestone 4's job); this milestone only makes the data storable/queryable at the storage layer.

## 5. Full-change verification

- [x] 5.1 Run `npm run test:unit -- knowledge-ingestion` and the relevant `packages/agentic-tools`
      unit test pattern for `operations.ts`, plus the targeted integration pattern from 3.3, together
      and confirm all green.
- [x] 5.2 Manually verify against a real ingested document (per the PRD's own Milestone 3 success
      criterion: "verified against real ingested documents") by querying the local dev/test Qdrant
      collection directly and confirming the payload shape.
