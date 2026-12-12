Execution order: one session, one worktree (`/home/prageeth/workspaces/nlp-ms-dispatch-issue-346-preretired-reingest`, branch `agent/dispatch-issue-346-preretired-reingest`, from `main` at `034d16cc`).

Rules:
- Run only the targeted test files, each on its own. Never run the full unit or integration suites.
- Write each test and see it RED before editing any implementation file.
- No local Kind cluster: the integration case is validated by the PR's CI run.
- Archive this change after `skip-unchanged-kb-ingest-and-fail-at-cap`: its delta is written against the requirements as that change leaves them.

## 1. Spec

- [x] 1.1 Read how #264 specifies the unchanged skip (`openspec/changes/skip-unchanged-kb-ingest-and-fail-at-cap`, design D1, Non-Goals and Risks) and where the pre-retired state comes from (design Context).
- [x] 1.2 Write this change's proposal, design and delta spec. `openspec validate skip-unchanged-pre-retired-kb-ingest --strict`: valid.

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts`:
  - remove the test that pinned the old behaviour ("a uri whose only version is retired (a pre-retired first ingest) is written again");
  - add the describe "a document the uri holds only as retired (pre-retired) is compared with its highest version": unchanged (nothing written or embedded, `retiredVersion`, no `activeVersion`, the log line); three git-sync-style runs; a change of text, count, order, caller metadata, a frontmatter field or the embedding model; only the highest version compared; a document now declared active; a document equal to an out-of-band retired copy that would be written active (design D2); a missing or stray chunk in the highest version; and the concurrent cases of design D4 on `interleave`;
  - assert the active path's answer carries no `retiredVersion`.

  RED: 5 failed, 46 passed. The 5 are the unchanged cases. The 46 include the change and not-settled cases, which already write today; they pin that the change keeps writing them.
- [x] 2.2 `tests/unit/interfaces/knowledge-rest-api.test.ts`: `unchangedIngestFields` builds `{ unchanged, retiredVersion }`, and the schema keeps `retiredVersion`. RED: 1 failed, 25 passed.
- [x] 2.3 `tests/unit/jobs/knowledge-git-sync-worker.test.ts`: a pre-retired unchanged file counts in `filesUnchanged`. Characterises existing behaviour (the worker counts any `unchanged: true`), so GREEN on `main`: 16 passed.
- [x] 2.4 `tests/unit/core/knowledge-ingestion-job.test.ts`: the Job runner returns an unchanged pre-retired success line as it is. Characterises existing behaviour, GREEN on `main`: 94 passed.
- [x] 2.5 `tests/integration/tools/manage-knowledge.test.ts`: POST a pre-retired document (version 1, retired), PUT the same (unchanged, `retiredVersion: 1`, no `activeVersion`, still one version), PUT changed content (version 2, retired), PUT it again (unchanged, `retiredVersion: 2`), then delete. The #264 case beside it pins the active path. CI only: GREEN in PR #360's first run (job `integration-test (base-group-1)`, `manage-knowledge.test.ts` 35 passed, both cases included).

## 3. Implementation (GREEN)

- [x] 3.1 `src/core/knowledge-ingestion.ts`: `findUnchangedActiveVersion` becomes `findUnchangedVersion` (design D1, D2); the unchanged answer and log line for a retired version (design D3); `unchangedIngestFields` builds `retiredVersion`.
- [x] 3.2 `src/core/knowledge-types.ts`: `IngestResponse.retiredVersion`. `src/interfaces/schemas/knowledge.ts`: `KnowledgeIngestDataSchema.retiredVersion`.
- [x] 3.3 GREEN: `knowledge-unchanged-ingest-and-read-cap` 51 passed; `knowledge-rest-api` 26 passed; `knowledge-git-sync-worker` 16 passed; `knowledge-ingestion-job` 94 passed. `tsc --noEmit` clean; `typecheck:tests` none above the baseline; `eslint` on the changed files clean.

## 4. Docs and release

- [x] 4.1 `docs/knowledge-ingestion-architecture.md` (Step 2b and the lifecycle section) and `docs/troubleshooting.md` (growth section and its table), with a log line and answer captured on 2026-12-05 by running `ingestKnowledgeDocument` against the in-memory plugin fake.
- [x] 4.2 Changelog fragment `changelog.d/skip-unchanged-pre-retired-kb-ingest.bugfix.md`.
- [x] 4.3 PR #360 closing #346. Cross-Agent Review: Codex `gpt-6.1-terra (medium)`, APPROVE with no actionable findings, `Doubts: none`. CI green on the first run.
