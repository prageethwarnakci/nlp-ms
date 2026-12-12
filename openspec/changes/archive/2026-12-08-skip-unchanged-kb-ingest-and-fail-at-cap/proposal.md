## Why

The knowledge base keeps every version of a document forever, and every ingest writes a new version, even when nothing changed (GitHub issue #264).

- An ingest of identical content writes the whole document again. It stores a new version, embeds every chunk and retires the old version, and nothing ever deletes the retired one.
  - Measured on `main` with the stateful plugin fake, a 3-chunk document re-ingested unchanged: 6 writes (3 `vector_store`, 3 `vector_update_payload`), 3 embedding calls and 2 reads. The uri goes from 3 points to 6.
  - The git-sync CronJob re-ingests every file of its source on each run (example schedule every 6 hours, `charts/values.yaml:455`). An unchanged repository therefore adds one version per file per run.
- Every per-uri read is capped at `URI_QUERY_LIMIT` = 10000 points (`src/core/knowledge-ingestion.ts:54`). Qdrant scrolls in point-id order (`packages/agentic-tools/src/qdrant/operations.ts:364`), and point ids are uuidv5 hashes (`packages/agentic-tools/src/tools/knowledge.ts:73-75`). A truncated read is therefore an arbitrary subset of the uri's versions.
  - Today every caller except the reconciler acts on that subset silently. Measured on `main`, with version 1 at 10000 retired points and version 2 active (3 points):
    - the ingest fails `INGEST_VERSION_CONFLICT` after 5 claim attempts;
    - `listVersions` lists only version 1;
    - rollback to 2 answers "Version 2 does not exist for this URI";
    - deleteByUri reports success and leaves 3 points behind.

The issue's direction comment decides the fix: skip unchanged content, make the cap an explicit error, add a growth signal, and defer deletion.

## What Changes

- **An ingest of content the active version already holds writes nothing (`ingestKnowledgeDocument`).**
  - After chunking and before any embedding or write, each claim attempt compares the new chunks with the uri's active version.
  - The comparison covers each chunk's full payload except the per-version keys (`version`, `ingestedAt`, `lifecycleState`, `supersedesVersion`). That means text and checksum, chunk count and order, caller metadata, frontmatter, the OKF fields, and a new `embeddingModel` field.
  - The comparison applies only when exactly one version is active and that version is whole.
  - When the content is unchanged, the ingest answers success with `chunksCreated: 0` and the additive fields `unchanged: true` and `activeVersion: <n>`.
  - The REST ingest answer's `data` carries the same two optional fields. The git-sync summary counts such files in a new `filesUnchanged`.
- **A per-uri read that reaches the cap is an explicit, controlled error.**
  - `queryChunksByUri` and `queryChunksByUriGuarded` throw `KnowledgeUriReadCappedError` when a read returns `URI_QUERY_LIMIT` points.
  - The ingest, `listVersions` and rollback answer an error with code `KNOWLEDGE_URI_READ_CAPPED`, the uri and the limit, and write nothing.
  - The ingest's cutover re-read falls back to its complete start read, which is existing behaviour for a failed re-read.
  - The reconciler opts out and keeps its own read-capped skip.
- **Deviation: a delete by uri reads again instead of failing.**
  - The direction says `deleteChunksByUri` fails at the cap. Here it deletes what it read and reads again while a read comes back full, so the delete is complete.
  - Failing would leave a capped uri with no way out short of deleting the whole knowledge base. Design D3 gives the reasons.
  - The MCP `deleteByUri` used a private copy of the delete with a single read (`src/tools/manage-knowledge.ts:711-788`). It now uses the core function.
- **A growth signal.** An ingest of a uri that holds more than `URI_POINTS_WARN_THRESHOLD` = 5000 points logs one warning, with the uri, the point and version counts, the threshold and the limit.
- **Deferred: deletion of retired versions.** Nothing is deleted. The design records the trigger for revisiting it (the warning firing) and the default policy for then. The reconciler stays retire-only.

No MCP schema changes: the `manageKnowledge` input schema (`src/tools/manage-knowledge.ts:67`) is unchanged, and the tool has no output schema. The REST paths are unchanged. The REST ingest `data` gains two optional fields. There is no `force` flag today (design Context), so none is added.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `okf-document-lifecycle-versioning`:
  - modifies "Every ingested chunk carries a version number", so that only a changed re-ingest writes a new version;
  - modifies "Version history for a URI can be listed", which now fails at the read cap;
  - adds "Re-ingesting content the active version already holds writes nothing";
  - adds "An operation that needs every point of a uri fails at the read cap instead of acting on part of it";
  - adds "An ingest of a uri that holds many points logs a growth warning".

## Impact

- **Code:**
  - `src/core/knowledge-ingestion.ts`
  - `src/core/knowledge-types.ts`
  - `src/tools/manage-knowledge.ts`
  - `src/core/knowledge-cutover-reconciler.ts`
  - `src/jobs/knowledge-git-sync-worker.ts`
  - `src/interfaces/rest-api.ts` (one spread in the ingest answer)
  - `src/interfaces/schemas/knowledge.ts`
- **Stored data:** every new chunk carries `embeddingModel`. Chunks stored before it lack the field, so the first ingest of each uri after the upgrade writes one more version, once.
- **Tests:**
  - New unit file `tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts`.
  - Additions to the git-sync, REST and Job-runner unit tests.
  - The stateful fake's chunker now returns the SHA-256 checksum the plugin returns.
  - One new integration case in `tests/integration/tools/manage-knowledge.test.ts`.
  - Two integration assertions that pinned a second write of identical content are updated (design "Tests whose assertions change").
- **Docs:** `docs/knowledge-ingestion-architecture.md` and `docs/troubleshooting.md`.
