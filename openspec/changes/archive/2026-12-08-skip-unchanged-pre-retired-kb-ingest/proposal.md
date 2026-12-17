## Why

A document ingested as pre-retired writes a new version on every ingest, even when nothing changed (GitHub issue #346).

- A document whose frontmatter declares `lifecycle-state: retired` (archival or historical content) is stored as retired on its first ingest. `buildChunkPayload` honours the declared state when no version of the uri is active (`src/core/knowledge-ingestion.ts:551-553`).
- The unchanged-ingest skip of GitHub issue #264 (OpenSpec change `skip-unchanged-kb-ingest-and-fail-at-cap`, PR #337) compares only an active version: `findUnchangedActiveVersion` returns `undefined` unless exactly one version has an active chunk (`src/core/knowledge-ingestion.ts:656-657`). A pre-retired uri has none.
- So every ingest of a pre-retired document writes a full new retired version. Git sync re-ingests every file on every run, and nothing deletes a retired version, so such a uri grows without bound until the growth warning (5000 points) and then the read cap (10000 points) stop it.
- The #264 change listed this as a follow-up (its design, Risks and Non-Goals), and a unit test pinned the old behaviour (`tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts:207-214`).

## What Changes

- **An ingest of a pre-retired document the uri already holds writes nothing.** When no chunk of the uri is active, each claim attempt compares the new chunks with the uri's highest version, by the same payload comparison as #264. When they are equal it writes nothing: no embedding, no point, no lifecycle flip, no claimed version number.
- **Lifecycle state is part of the decision.** The stored chunks must be in the state the new write would give them. For a uri with no active version that is the state the document declares, so a document that would be written active is never answered unchanged by a retired copy. For the active version, nothing changes: its chunks must all be active, as before.
- **The answer.** Success with `chunksCreated: 0`, `chunkIds: []`, `unchanged: true` and a new optional field `retiredVersion: <n>`, the retired version that holds the document. It never carries `activeVersion`, because no version is active. The REST ingest answer's `data` carries the same fields. The git-sync summary counts the file in `filesUnchanged`, as it counts any answer with `unchanged: true`.
- **A changed pre-retired document still writes a new version**, retired as it declares, exactly as today.
- **An active document behaves exactly as before**: the same comparison, the same answer with `activeVersion`, the same log line.

No MCP schema changes: the `manageKnowledge` input schema is unchanged and the tool has no output schema. No REST path changes. The REST ingest `data` gains one optional field, `retiredVersion`, present only on this path.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `okf-document-lifecycle-versioning`:
  - modifies "Every ingested chunk carries a version number", so that an ingest writes a new version only when the uri does not already hold its document, active or pre-retired;
  - adds "Re-ingesting a document the uri holds only as retired writes nothing".

This change's delta is written against the requirements as the change `skip-unchanged-kb-ingest-and-fail-at-cap` leaves them, which is not archived yet. Archive that change first.

## Impact

- **Code:**
  - `src/core/knowledge-ingestion.ts` (`findUnchangedActiveVersion` becomes `findUnchangedVersion`; the unchanged answer; `unchangedIngestFields`)
  - `src/core/knowledge-types.ts` (`IngestResponse.retiredVersion`)
  - `src/interfaces/schemas/knowledge.ts` (`KnowledgeIngestDataSchema.retiredVersion`)
- **Stored data:** none changes. No migration.
- **Tests:**
  - `tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts`: the test that pinned the old behaviour changes, and new cases cover the pre-retired path.
  - `tests/unit/interfaces/knowledge-rest-api.test.ts`, `tests/unit/jobs/knowledge-git-sync-worker.test.ts`, `tests/unit/core/knowledge-ingestion-job.test.ts`: the new field.
  - One new integration case in `tests/integration/tools/manage-knowledge.test.ts`.
- **Docs:** `docs/knowledge-ingestion-architecture.md` and `docs/troubleshooting.md`.
