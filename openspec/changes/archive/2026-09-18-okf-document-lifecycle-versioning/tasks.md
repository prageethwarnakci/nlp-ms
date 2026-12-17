## 1. Version-aware chunk IDs (unit tests first)

- [x] 1.1 Write unit tests in `packages/agentic-tools/tests/unit/tools/knowledge.test.ts` (or the
      existing test file for `generateChunkId`, if different — search first per this repo's
      "Always Check for Reusability" rule) covering: `generateChunkId(uri, chunkIndex, version)` is
      deterministic (same inputs -> same ID every call); different `version` values for the same
      `uri`/`chunkIndex` produce different IDs; the existing two-argument call sites that don't yet
      pass `version` are updated in the same change (no silent default that reintroduces
      version-collision). Run the file's existing unit test command and confirm new cases fail
      (RED).
- [x] 1.2 Update `generateChunkId()` (`packages/agentic-tools/src/tools/knowledge.ts:68-70`) to
      accept and incorporate `version` into the UUIDv5 seed (design.md Decision 1), and update its
      one call site (`knowledge.ts:157`) to pass the version supplied by the caller. Re-run 1.1's
      tests and confirm GREEN.

## 2. Version-aware ingestion cutover (unit tests first, per design.md Decision 2)

- [x] 2.1 Write unit tests in `tests/unit/core/knowledge-ingestion.test.ts` covering
      `ingestKnowledgeDocument()`'s new re-ingestion path: first ingestion of a `uri` writes
      `version: 1`, `lifecycleState: "active"`, no `supersedesVersion`; re-ingesting an existing
      `uri` at active version `N` writes new chunks at `version: N+1` with
      `supersedesVersion: N`, and only after every new-version `vector_store` call succeeds does
      the previous version's chunks get flipped to `retired`; a `uri` with pre-existing points that
      have no `version` field is treated as currently at version 1 for this computation (design.md
      Decision 4). Mock the plugin-tool boundary (`invokePluginTool`) per this file's existing
      mocking pattern. Run `npm run test:unit -- knowledge-ingestion` and confirm the new cases
      fail (RED).
- [x] 2.2 Write a negative unit test: when a new-version `vector_store` call fails partway through
      (e.g. the second of three chunks), the previously-successful new-version points for this
      attempt are deleted, and the previous version's chunks remain `active` and unmodified (never
      flipped to `retired`). Run `npm run test:unit -- knowledge-ingestion` and confirm this case
      also fails (RED).
- [x] 2.3 Implement the version-aware cutover in `ingestKnowledgeDocument()`
      (`src/core/knowledge-ingestion.ts:206` replaces the current unconditional
      `deleteChunksByUri()` call): query existing chunks for `uri`, compute the current active
      version (default 1 if absent per Decision 4), write new-version chunks via `generateChunkId`
      + `vector_store` with `version`/`supersedesVersion` payload fields, on full success flip the
      previous version's points to `retired` via a payload-update call, on partial failure delete
      the new attempt's already-written points and leave the previous version untouched. Re-run
      2.1 and 2.2 and confirm GREEN.

## 3. Version listing and rollback (integration tests first)

- [x] 3.1 Write an integration test in `tests/integration/tools/manage-knowledge.test.ts` covering
      the full lifecycle: ingest a `uri` three times with different content, list its versions and
      assert versions 1 and 2 show `retired` and version 3 shows `active` (spec's "Listing versions
      after multiple re-ingestions" scenario), then roll back to version 1 and assert version 1's
      chunks are now `active`, version 3's are `retired`, and a search for content unique to
      version 1 (with default lifecycleState filtering) now returns it. Also cover the negative
      case: rolling back to a nonexistent version number returns a controlled validation error and
      modifies no chunks (spec's "Rollback to a non-existent version is rejected" scenario). Run
      `npm run test:integration -- manage-knowledge` and confirm these new cases fail (RED).
- [x] 3.2 Add `listVersions` and `rollback` operations to `manageKnowledge`
      (`src/tools/manage-knowledge.ts` — extend `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA`'s `operation`
      enum and `ManageKnowledgeInput`, following the existing `deleteByUri`/`deleteAll` handler
      pattern) and their REST surface (`src/interfaces/routes/index.ts`, following the existing
      `/api/v1/knowledge` route registration pattern — e.g. `GET /api/v1/knowledge/versions?uri=`
      and `POST /api/v1/knowledge/rollback`). `listVersions` returns each known version number and
      its current `lifecycleState` for a `uri`; `rollback` performs the flip described in
      design.md Decision 3. Re-run 3.1 and confirm GREEN.
- [x] 3.3 Write a negative integration test: `listVersions`/`rollback` called with a missing
      required `uri` parameter returns a controlled 400-style validation error, not a raw
      exception, consistent with this repo's existing parameter-validation pattern for
      `deleteByUri`. Run `npm run test:integration -- manage-knowledge` and confirm GREEN.

## 4. Documentation

- [x] 4.1 Update `docs/knowledge-ingestion-architecture.md` to describe version-aware chunk IDs,
      the two-phase write-then-retire cutover, the pre-existing-point default (Decision 4), and the
      new `listVersions`/`rollback` operations. Verify: doc accurately describes the shipped
      behavior (spot check against the actual code, not just this design doc).
- [x] 4.2 Add a changelog fragment (`changelog.d/<slug>.feature.md`, towncrier naming per
      `CLAUDE.md`) describing document lifecycle/versioning and rollback.
- [x] 4.3 Update the `im` submodule's `nlp-kb-README.md` to note that re-ingesting a document now
      creates a new version rather than replacing content in place, and that prior versions remain
      recoverable via rollback — closing out PRD #108's Milestone 7 documentation item for this
      capability's slice (the milestone-spanning doc pass may still need other milestones' slices
      addressed separately).

## 5. Full-change verification

- [x] 5.1 Run `npm run test:unit -- knowledge-ingestion`, the Task 1.1 chunk-ID unit test file, and
      `npm run test:integration -- manage-knowledge` (targeted patterns only, not the full suite)
      and confirm all pass together.
- [x] 5.2 Manually verify PRD #108's stated success criterion end-to-end against a real deployed
      cluster: re-ingest an updated version of a document and confirm the previous version's
      chunks are no longer retrievable as current/active knowledge (per `okf-metadata-filtered-
      search`'s existing default-excludes-retired behavior) — capture this as evidence in the
      implementation PR's description, not just as a passing automated test.
