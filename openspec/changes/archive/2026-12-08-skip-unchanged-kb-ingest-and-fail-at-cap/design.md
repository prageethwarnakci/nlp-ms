## Context

GitHub issue #264 asks what stops the knowledge base from growing without bound. Its last comment (the "Direction") decides four things:

1. Content that has not changed writes no new version.
2. The per-uri read cap becomes an explicit error.
3. A warning is logged when a uri grows large.
4. Deletion of retired versions is deferred, with a recorded trigger and default policy.

Unless stated otherwise, every `file:line` below is on `main` at `ca9a51da`. The measurements were taken on `main` with the stateful plugin fake (`tests/unit/core/_helpers/knowledge-store-fake.ts`) and the real plugin chunker. The scripts were throwaway and are not committed.

### What an ingest of identical content writes today

`ingestKnowledgeDocument` (`src/core/knowledge-ingestion.ts:526`) never looks at the stored content.

- Each claim attempt reads the uri (`:664`) and derives the next version from the highest version on record (`:666-668`). It then chunks the body (`:679-683`), stores chunk 0 only if absent (`:758-764`), stores the rest (`:827-888`) and runs the cutover (`:898`).
- Re-ingesting a 3-chunk document unchanged costs:
  - 3 `vector_store` writes, the first with `ifAbsent`;
  - 3 `vector_update_payload` writes, which retire version 1;
  - 3 embedding calls and 2 reads.
- The uri goes from 3 points to 6, and version 2 becomes active with the same text.
- The git-sync worker re-ingests every file of its source on every run (`src/jobs/knowledge-git-sync-worker.ts:155`). The example schedule is every 6 hours (`charts/values.yaml:455`). So an unchanged repository of F files adds F versions every run, and none is ever deleted.

### What the checksum covers, and whether chunking is deterministic

- The plugin splits the body (frontmatter removed by `splitFrontmatter`, `src/core/knowledge-ingestion.ts:575`) with `RecursiveCharacterTextSplitter`, using a chunk size of 1000 and an overlap of 200 (`packages/agentic-tools/src/tools/knowledge.ts:130-131,165-167`).
- Each chunk's `checksum` is the SHA-256 of that chunk's text (`:80-82,178`). It does not cover:
  - the frontmatter;
  - the caller's metadata;
  - the uri;
  - the version;
  - the embedding model.

  All of these are in the payload (`src/core/knowledge-ingestion.ts:429-472`; metadata at `:445`, OKF fields from `buildOkfPayloadFields` at `:490`).
- The embedding input is the chunk text prefixed with the domain, scope and service frontmatter (`buildEmbeddingInputPrefix`, `:515`). So a change of frontmatter changes the vector even when every checksum is equal.
- **Measured.** One 5988-character body was chunked 20 times at versions 1 to 3. Every run gave the same 8 `(chunkIndex, totalChunks, checksum)` triples. A one-character edit in the last paragraph changed only chunk 7's checksum. Point ids differ across versions (`generateChunkId(uri, chunkIndex, version)`, `knowledge.ts:73-75`). Chunking is deterministic for a given body.

### What each caller of the per-uri read does at the cap today

`queryChunksByUri` (`src/core/knowledge-ingestion.ts:166-172`) and `queryChunksByUriGuarded` (`:180-194`) read at most `URI_QUERY_LIMIT` = 10000 points (`:54`).

Qdrant scrolls in point-id order (`packages/agentic-tools/src/qdrant/operations.ts:364`), and ids are uuidv5 hashes. A truncated read is therefore an arbitrary subset of the uri's versions.

The measurement seeded version 1 as 10000 retired points and version 2 as 3 active points; the fake's read returned only version 1.

| Caller | Code | Today, at the cap (measured) |
|---|---|---|
| Ingest: version derivation and the claim | `knowledge-ingestion.ts:664` | Derived version 2, which exists, so all 5 claims failed (`MAX_VERSION_CLAIM_ATTEMPTS`, `:38`). `INGEST_VERSION_CONFLICT` (`:817`); nothing stored. If the missing points had been older versions instead, it would have derived a free number and cut over from a partial read. |
| Ingest: the cutover's re-read | `:1094-1111` | Acts on the partial read. A failed re-read already falls back to the start read (`:1109`). |
| `listVersions` | `src/tools/manage-knowledge.ts:906` | Success, listing only version 1. The active version is missing. |
| Rollback | `manage-knowledge.ts:1018` | "Version 2 does not exist for this URI" (`:1022`) for a version that exists. |
| MCP `deleteByUri` | private copy `manage-knowledge.ts:711-788`, one read with a literal `limit: 10000` (`:722`), called at `:820` | Success with `chunksDeleted: 10000`. 3 points are left behind. |
| Core `deleteChunksByUri` (git-sync's delete of a file gone upstream, and `deleteKnowledgeByUri`) | `knowledge-ingestion.ts:196-225`, called at `src/jobs/knowledge-git-sync-worker.ts:179` and `knowledge-ingestion.ts:1214` | The same as the MCP delete. |
| Cutover reconciler | `src/core/knowledge-cutover-reconciler.ts:259,308,369` | Skips the uri as `read-capped` (`:309-319`). This is the only caller that checks. |

### No `force` flag exists

Nothing can force a write today:
- the `manageKnowledge` input schema has no such field (`src/tools/manage-knowledge.ts:67`);
- the REST ingest body has none;
- the Job's environment has none.

The word appears only in a `rest-api.ts` comment about which query parameters a log line keeps (`src/interfaces/rest-api.ts:46`). So no existing flag must keep writing, and none is added (Non-Goals).

## Goals / Non-Goals

**Goals:**
- An ingest of content the active version already holds writes nothing, and its answer says so additively.
- Any difference counts as a change:
  - text;
  - chunk count;
  - chunk order;
  - metadata the payload or the embedding depends on;
  - the embedding model.
- Every operation that needs a complete read of a uri refuses a read that reached the cap, with a controlled error. The reconciler keeps its skip.
- An ingest logs one warning when its uri holds more than a threshold of points.
- The deferred deletion policy and its trigger are recorded.

**Non-Goals:**
- Deleting retired versions (Direction item 4: deferred, D5).
- A `force` option. None exists today. One could be added later as an additive input field.
- Paging the per-uri reads (#266 added `offset` paging to `vector_query`) so that the cap disappears. A guarded read's token covers one read, so paging the guarded reads needs its own design.
- The per-source REST reads with their own `limit: 10000` (`src/interfaces/rest-api.ts:870,964`). They are not per-uri reads, and the Direction does not name them.
- Comparing against a retired version, or the highest version, rather than the active one.

## Decisions

### D1: An ingest compares the new chunks with the active version before embedding, and writes nothing when they are equal

**Where.** The comparison happens inside each claim attempt, after `knowledge_chunk` and before `collection_initialize`, any embedding or any write. It uses that attempt's read.
- An unchanged ingest costs 1 read and 1 chunk call: no embedding and no write.
- An attempt that lost its claim reads again and decides again. If the ingest that won the claim stored this same document and cut over, the loser answers "unchanged" against it.

**What is compared.** For each new chunk, the payload the ingest would write (`buildChunkPayload`) is compared with the stored chunk of the same `chunkIndex`.
- Both sides go through a JSON round trip (what Qdrant stores) and are compared with object keys in sorted order.
- Four per-version keys are left out: `version`, `ingestedAt`, `lifecycleState` and `supersedesVersion`. Two writes of one document always differ in these.
- Everything else is compared:
  - `content`, `checksum`, `chunkIndex`, `totalChunks`, `uri` and `extractedPolicyIds`;
  - the merged frontmatter and caller `metadata`;
  - the OKF fields;
  - `embeddingModel` (D2).
- A payload key added in a later release is compared too. The first ingest after such a release counts as a change, which is the safe direction.
- Checksums alone would miss a change of metadata or frontmatter (Context). The Direction counts such a change as a change.

**When the active version is compared at all.** The uri must be settled. If any of these conditions fails, the ingest writes as it does today, and its cutover settles the uri:
- exactly one version has a chunk that is not retired;
- none of that version's chunks is retired;
- the version holds exactly one stored chunk per new chunk, and each new chunk's index is among them.

This means:
- An ingest that overlaps a write in flight, a half-applied rollback, a partly retired version, a version missing a chunk or a stray extra chunk is never "unchanged".
- A uri whose only version was ingested pre-retired (frontmatter `lifecycle-state: retired`, honoured on a first ingest, `knowledge-ingestion.ts:469`) has no active version. Every ingest of it still writes (Risks).

**The answer.** Success with:

```json
{ "chunksCreated": 0, "chunkIds": [], "unchanged": true, "activeVersion": 7,
  "message": "Document unchanged: version 7 is already active with the same content and metadata; nothing was written" }
```

`unchanged` and `activeVersion` are new optional fields of `IngestResponse` (`src/core/knowledge-types.ts`), present only on this path. An info log line carries the uri and the version.
- **MCP.** `manageKnowledge` returns this object as its JSON text. The tool has no output schema.
- **REST.** `data` gains the same two optional fields through `unchangedIngestFields`. `KnowledgeIngestDataSchema` declares them; its `zod` object would otherwise strip them.
- **Job mode.** The worker prints the result as its last line (`src/jobs/knowledge-ingest-worker.ts:61`), and the runner returns the parsed success as it is (`src/core/knowledge-ingestion-job.ts:708-721`). This is pinned by a unit test.
- **Git sync.** The summary gains `filesUnchanged`, a subset of `filesProcessed`.

**Alternatives considered:**
- *Compare checksums, chunk count and order only.* Misses frontmatter, metadata and model changes.
- *Store a whole-document hash and compare it before chunking.* Saves one chunk call, but adds a field whose inputs must track everything the payload holds. Comparing the payload compares what is actually stored.
- *Compare with the highest version.* After a rollback, the highest version is retired content. The Direction says active.
- *Skip the comparison for a uri with two active versions by picking the newest.* That overlaps a cutover in flight. Writing lets the existing cutover settle it.

### D2: Each chunk records the embedding model, as `embeddingModel`

The vector depends on the model as well as the text. Without the field, a switch of embedding model (for example `EMBEDDINGS_PROVIDER`) with the same documents would be answered "unchanged". The collection would keep vectors from the old model.

`embeddingModel` = `<provider>/<model>/<dimensions>`, from `EmbeddingService.getStatus()` and `getDimensions()`. A missing provider or model is written as `unknown`.

Chunks stored before this change have no such field, so they compare as changed. The first ingest of each uri after the upgrade writes one more version, once (Migration).

**Alternatives considered:**
- *Compare dimensions only.* Misses a switch between two models of the same size.
- *Record the model on the collection.* Gives no per-uri answer.

### D3: A per-uri read that reaches the cap throws, and each caller that needs every point answers a controlled error; a delete reads again instead

**Throwing by default.** `queryChunksByUri` and `queryChunksByUriGuarded` throw `KnowledgeUriReadCappedError` when a read returns `URI_QUERY_LIMIT` points. Making the error the default means a new caller cannot act on a truncated read by accident. The option `{ allowCapped: true }` returns the read as it is, for a caller that checks the count itself.

| Caller | Now |
|---|---|
| Ingest | Error `{ operation: 'ingest', code: 'KNOWLEDGE_URI_READ_CAPPED', uri, readLimit }`, "Nothing was stored". The read before the claim throws, so nothing is chunked, embedded or stored. |
| Ingest cutover re-read | Falls back to the start read, as for any failed re-read (`knowledge-ingestion.ts:1094-1111`), with its warning carrying the reason. The start read was below the cap, or the ingest would have stopped there. |
| `listVersions` | Error with the code. Lists nothing. |
| Rollback | Error with the code, "Nothing was written". If an earlier attempt had already flipped a chunk, it says "may be partly applied" instead. |
| `deleteChunksByUri`, MCP `deleteByUri` | Complete delete: see the deviation below. The MCP handler now calls the core function. |
| Reconciler | Passes `allowCapped` at its three reads and keeps its own `read-capped` skip, unchanged. |

The error message also names the way out: deleting the uri and ingesting it again starts a new history.

**Deviation from the Direction: delete completes instead of failing.** The Direction lists `deleteChunksByUri` among the callers that fail at the cap. Here it instead:
1. deletes every point the read returned;
2. reads again while the last read was full;
3. stops when a read comes back below the cap, which then holds every remaining point.

A point that is still there after its delete stops the loop with an error, instead of looping forever.

The Direction's intent is that no caller works on a silently truncated set. A delete that loops until a read is below the cap meets that intent. Failing would leave a capped uri with no way out: ingest, `listVersions` and rollback all refuse it, the reconciler skips it, and only `deleteAll` of the whole knowledge base would remain. Git sync could also never remove a capped file that was deleted upstream. The safest option that still meets the intent is the complete delete.

The private copy in `manage-knowledge.ts` is replaced by the core function, so the MCP and git-sync deletes cannot drift apart. That copy's failure text, "Failed to query chunks for deletion", becomes the core text, "Failed to query chunks for URI". No test asserts either.

**Answers outside the core:**
- **REST.** `classifyIngestFailure` answers every non-conflict code as 500 `INGEST_ERROR` (`src/core/knowledge-ingest-conflict.ts`). The details carry the error object with `KNOWLEDGE_URI_READ_CAPPED`. A dedicated HTTP status would change the REST contract, and the Direction does not name one, so it is a follow-up.
- **Job mode.** The worker exits 1 on any non-conflict failure (`src/jobs/knowledge-ingest-worker.ts:64-73`), so the Job is retried once and the caller gets a generic failure without the code. The ingest still refuses; nothing acts on the truncated read. Carrying the code through the Job is a follow-up.

**Alternatives considered:**
- *Page every per-uri read.* Removes the cap for unguarded reads, but not for the guarded read, whose token covers one read. A Non-Goal here.
- *Raise the limit.* Moves the cliff without removing it.
- *Have each caller check the count itself.* The reconciler does this today. Six call sites would each need it, and a new one could forget.

### D4: One warning when an ingest's uri holds more than 5000 points

`URI_POINTS_WARN_THRESHOLD = URI_QUERY_LIMIT / 2` = 5000.

**Why points, not versions.** The cap and the storage are both counted in points. A 400-chunk document reaches 5000 points in 13 versions; a 1-chunk document needs 5000 versions.

**Why half the cap.** A uri that keeps growing at the rate it has so far has as long again before its reads fail. That is time to act on the warning.

The first claim attempt's read logs one line, `The uri holds many stored points: its retired versions are never removed (GitHub issue #264)`, with `{ requestId, uri, points, versions, warnAbovePoints, readLimit }`. The ingest then goes on. An unchanged ingest logs it too, since it still reads the uri. A capped read fails before the warning; the error itself says why.

### D5: Deletion of retired versions is deferred (Direction item 4)

Nothing deletes a retired version. The reconciler stays retire-only. No deletion code is written.

**Trigger to revisit.** The D4 warning firing in a real deployment. Until it fires, the growth this change leaves comes only from documents that actually change, and a uri holds at most half its read cap.

**Default policy for then.** A separate GC worker, not the reconciler, deletes the retired versions of a uri except:
- the active version;
- the version before it, so a one-step rollback still works;
- the last N = 10 retired versions.

It deletes by point id. It never deletes a version that is not complete and is newer than the active one, because that may be an ingest still writing (the completeness rule of `isVersionComplete`, `knowledge-ingestion.ts:389`). It is guarded like the other lifecycle writes.

### D6: The comparison stays correct beside the version claim (#255) and the lifecycle guard (#274)

**An unchanged ingest makes no write.** It does not claim a version, store a point or flip a lifecycle state, so it cannot take a version number from another ingest. It does not replace a guard token, so it cannot refuse another operation's guarded write. Its answer is true as of the read it was decided from. It is the same answer the ingest would give if it ran whole before every operation that wrote after that read.

**Each concurrent case, pinned on the stateful fake** (`tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts`, with `interleave` and `hold`):
- **Two ingests of the active content read at once.** Both answer "unchanged". Nothing is written or refused.
- **Ingest B of the active content reads while ingest A has stored chunk 0 of a new version.** B sees two versions with chunks that are not retired, so it is not unchanged and writes. B's version is the newest and wins; the active content is B's. This is serial order A then B.
- **B reads before A stores anything.** B answers "unchanged", and A then writes and wins. This is serial order B then A.
- **B loses its claim to A, which stored the same document and cut over.** B's re-read finds A's version settled and identical, and B answers "unchanged" against it.
- **B reads while a rollback is half applied** (the target active, the previous version not yet retired). B is not unchanged and writes, and exactly one version ends active.

## Tests whose assertions change

Only tests that pinned "an ingest of identical content writes again" change:
- **`tests/integration/interfaces/knowledge-rest-api.test.ts:289-311`**, "should be idempotent - multiple PUTs with same content produce same result".
  - It asserted `data1.chunksCreated === data2.chunksCreated`, i.e. that the second PUT wrote the document again.
  - It now asserts the second PUT answers `chunksCreated: 0, unchanged: true, activeVersion: 1` for the same uri. The test's name and idempotency intent still hold.
- **`tests/integration/workflows/kb-gitknowledgesource-sync.test.ts:253-318`**, "should handle re-sync of same file without duplication".
  - Its success branch asserted the second POST wrote as many chunks as the first.
  - It now asserts `chunksCreated: 0, unchanged: true, activeVersion: 1`. The branch runs only when the POST is not answered `DUPLICATE_URI`.
- **`tests/integration/tools/kb-reingest-fixture-ensure.test.ts`.** Only a comment changes: it said the unconditional re-ingest "stores a second version". No assertion changes, because the helper treats any success as written.

No unit test assertion changes. The stateful fake's chunker now returns `sha256(text)` as the plugin does, instead of `sum-<index>`. No existing test depends on the old value: the four existing test files that use the fake (`knowledge-cutover-reconciler`, `knowledge-lifecycle-interleavings`, `knowledge-lifecycle-delete-interleavings`, `knowledge-reconcile-worker`) pass unchanged.

## Risks / Trade-offs

- **[Risk]** A payload key that differs between two writes of the same document, other than the four excluded keys, would make every ingest a change. → **Mitigation:** the payload is built only from the inputs and the four excluded keys (`buildChunkPayload`). The unit test of an identical re-ingest pins that it is unchanged, and the integration case pins it against real Qdrant in CI.
- **[Risk]** Qdrant could return a stored value in another JSON form than it was written in (key order, a whole float). → **Mitigation:** both sides are JSON round-tripped and compared with sorted keys. A remaining mismatch only costs a write, as today; it never skips a real change.
- **[Risk]** The first ingest of each uri after the upgrade writes one more version (no `embeddingModel` on old chunks). → **Mitigation:** this happens once per uri. It is stated in the changelog and Migration.
- **[Risk]** A pre-retired document (no active version) still writes a version on every ingest. → **Mitigation:** none in this change, because comparing with a retired version is a Non-Goal (the Direction says active). It is listed as a follow-up. D4's warning surfaces any such uri that grows.
- **[Risk]** In Job mode a capped ingest loses its code and is retried once (D3). → **Mitigation:** it still refuses; the error is in the Job's log. Listed as a follow-up.
- **[Risk]** The delete's re-read loop could run long against a plugin whose deletes do not take. → **Mitigation:** a point read again after its delete stops the loop with an error. This is pinned by a unit test.
- **[Trade-off]** The cutover re-read at the cap falls back to the start read, which predates the ingest's own writes and is unguarded. This is existing behaviour for any failed re-read. Failing the ingest instead would leave its stored version inactive on a uri the reconciler skips.

## Migration Plan

No data migration. Stored chunks keep working. Chunks without `embeddingModel` compare as changed, so the first ingest of each uri after the deploy writes one more version.

Rollback is a redeploy of the previous image:
- chunks with `embeddingModel` are read as before (the field is ignored);
- every ingest writes again;
- the capped reads go back to acting on part of the uri.

## Open Questions

None. The follow-ups are listed in Risks and Non-Goals.
