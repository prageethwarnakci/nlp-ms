## Context

GitHub issue #346: a document ingested as pre-retired writes a new retired version on every ingest. Unless stated otherwise, every `file:line` below is on `main` at `034d16cc`.

### How a document is stored pre-retired

- The OKF frontmatter field `lifecycle-state` is `active` or `retired` (`src/core/frontmatter.ts:79`). `buildOkfPayloadFields` puts it in the payload as `lifecycleState`, defaulting to `active` (`src/core/knowledge-ingestion.ts:581`).
- `buildChunkPayload` writes `lifecycleState: 'active'` when the uri has an active version, and the declared state otherwise (`src/core/knowledge-ingestion.ts:551-553`). So a document that declares `retired` is stored retired whenever no version of its uri is active: on its first ingest, and on every later ingest while all of its versions are retired.
- The cutover of such an ingest retires nothing: it stored nothing as active (`decideCutover`, `src/core/knowledge-ingestion.ts:1220-1222`).
- The merged frontmatter is also stored in the payload's `metadata` (`src/core/knowledge-ingestion.ts:525`), so `metadata['lifecycle-state']` records what the document declared.

### Why the #264 skip never applies to it

- Each claim attempt reads the uri, derives `currentActiveVersion` from the active chunks only, 0 when there are none (`src/core/knowledge-ingestion.ts:835-840`), and derives the new version as one above the highest existing version (`:836-838`).
- `findUnchangedActiveVersion` (`:652-667`) returns `undefined` unless exactly one version has an active chunk (`:656-657`). A pre-retired uri has none, so the ingest always writes.
- Every ingest therefore writes a full new retired version. Git sync re-ingests every file on every run (`src/jobs/knowledge-git-sync-worker.ts:157`), and no retired version is ever deleted (#264, design D5), so the uri grows without bound.
- The #264 change recorded this as a Risk and listed "comparing against a retired version" as a Non-Goal, because its Direction named the active version (`openspec/changes/skip-unchanged-kb-ingest-and-fail-at-cap/design.md`, Non-Goals and Risks). Issue #346 is that follow-up.
- A unit test pinned the old behaviour: "a uri whose only version is retired (a pre-retired first ingest) is written again" (`tests/unit/core/knowledge-unchanged-ingest-and-read-cap.test.ts:207-214`).

### When a uri has no active chunk

Through the ingest, rollback and reconciler flows, a uri with stored chunks but no active one arises only from pre-retired ingests:
- a cutover retires lower versions only after its own version is stored active (`decideCutover`, `:1223-1227`);
- a superseded ingest retires its own chunks only when another version is current (`:1204-1218`);
- a rollback activates its target before it retires the others (`src/tools/manage-knowledge.ts:979`);
- the reconciler retires down to the highest complete active version, so one stays active.

A uri can also end with no active chunk when something outside these flows retires its chunks. The integration helper `setLifecycleStateByUri` does exactly that, directly in Qdrant (`tests/integration/tools/manage-knowledge.test.ts:135`).

## Goals / Non-Goals

**Goals:**
- An ingest of a pre-retired document that the uri already holds, unchanged, writes nothing, and its answer says so.
- A changed pre-retired document still writes a new version.
- An active document behaves exactly as before: comparison, answer and log line.
- The comparison is the #264 comparison, so "unchanged" means the same thing on both paths.

**Non-Goals:**
- Deleting retired versions (still deferred, #264 design D5).
- Changing how a pre-retired document is stored: a changed pre-retired document is still written retired, as it declares.
- Changing what happens when a uri has an active version and a document declaring `retired` is ingested: it is still written active (`:551-553`, PRD #108 Milestone 6).
- A `force` option.

## Decisions

### D1: When no chunk of the uri is active, the ingest compares with the uri's highest version

`findUnchangedActiveVersion` becomes `findUnchangedVersion`. It picks the version to compare with as follows:
- exactly one version has a chunk that is not retired: that version, as before;
- the uri has chunks and none is active: the highest version on record;
- otherwise (two or more versions with active chunks, or an empty uri): none, and the ingest writes.

The comparison itself is unchanged: the stored version must hold one chunk for each new chunk, at the same `chunkIndex`, and each payload must be equal in everything but `version`, `ingestedAt`, `lifecycleState` and `supersedesVersion`. It is still made from each claim attempt's own read, before any embedding or write.

**Why the highest version.** It is the last document written for the uri, so it is what the source last said. If the document changed from A to B (versions 1 and 2, both retired) and A comes back, A is a change from the newest version, so it is written as version 3. This is the pre-retired counterpart of #264's "only the active version is compared": an older version that happens to be equal does not count.

**Why an incomplete highest version means "write".** A highest version with a missing or extra chunk is an ingest still storing, or one that died. The comparison fails on the chunk count, so the ingest writes, which is #264's "a uri that is not settled is not compared" for this path. Writing is the safe direction: it costs a version, and never skips a real change.

**Alternatives considered:**
- *Compare with any retired version that matches.* Re-ingesting an older content would then be "unchanged" against an older version while the newest version holds something else, so the uri's newest version would no longer be the document's current text.
- *Compare with the highest complete version, skipping an incomplete one above it.* That would answer "unchanged" while another ingest may be storing a newer document. #264 writes in that situation; so does this.
- *Store pre-retired documents as active-then-retired, or keep a document hash elsewhere.* Changes how pre-retired documents are stored, which is a Non-Goal, and needs a migration.

### D2: The stored chunks must be in the lifecycle state the new write would give them

`lifecycleState` is left out of the payload comparison, because the active path compares an active version against new chunks that would be written active. For the no-active path, leaving it out entirely would be wrong: a document that would be written `active` (no frontmatter, or `lifecycle-state: active`) could be answered unchanged by a retired copy of itself, and the ingest meant to make it current would write nothing.

So each stored chunk's lifecycle state must equal the state its new chunk would be written in:
- **Active path.** The new chunks would be written `active` (there is an active version), so every stored chunk must be active. That is exactly today's "none of that version's chunks is retired". No behaviour changes.
- **No-active path.** The new chunks would be written in the state the document declares. A document declaring `retired` compares with its retired highest version. A document that would be written `active` never matches, so it is written, becomes the active version, and the uri gets an active version again.

Usually the stored `metadata['lifecycle-state']` already differs in that case (Context). It does not when the chunks were retired outside the ingest flows (Context, `setLifecycleStateByUri`), or when a frontmatter-less document's version was retired that way. D2 covers those.

**Alternative considered:** *compare `metadata` only.* It misses the cases above.

### D3: The answer carries `unchanged: true` and `retiredVersion`, never `activeVersion`

```json
{ "success": true, "operation": "ingest", "chunksCreated": 0, "chunkIds": [], "uri": "…",
  "unchanged": true, "retiredVersion": 2,
  "message": "Document unchanged: version 2 already holds the same content and metadata, retired as the document declares; nothing was written" }
```

- `retiredVersion` is a new optional field of `IngestResponse` (`src/core/knowledge-types.ts`), present only on this path. An answer has at most one of `activeVersion` and `retiredVersion`, and either only with `unchanged: true`.
- **MCP.** `manageKnowledge` returns the object as its JSON text. The tool has no output schema.
- **REST.** `unchangedIngestFields` (`src/core/knowledge-ingestion.ts:686-689`) returns `{ unchanged: true, retiredVersion }` for it, and `KnowledgeIngestDataSchema` (`src/interfaces/schemas/knowledge.ts:230-240`) declares the field, or `zod` would strip it.
- **Job mode.** The runner returns the worker's parsed success as it is (#264 design D1), so the field passes through. A unit test pins it.
- **Git sync.** The worker counts any answer with `unchanged: true` in `filesUnchanged` (`src/jobs/knowledge-git-sync-worker.ts:166`). No code change; a unit test pins it.
- One info log line, `Document unchanged: its retired version already holds this content and metadata, and no version of the uri is active; nothing was written`, with `requestId`, `uri`, `retiredVersion`, `chunks` and `attempt`. The active path's log line and answer are unchanged.

**Why a new field rather than `activeVersion`.** The issue asks that the document be reported "as unchanged, as an unchanged active document does today". `unchanged: true` does that. Reporting the retired version as `activeVersion` would tell a caller that version is active, and a search by default leaves retired chunks out, so the caller would look for content it cannot find.

**Alternative considered:** *`unchanged: true` with no version.* Honest, but the caller loses which version holds the document, which `listVersions` or a rollback needs.

### D4: Concurrency is as #264 design D6

An unchanged ingest writes nothing: it claims no version, stores no point, flips nothing and replaces no guard token. Its answer is true as of the read it decided from. Pinned on the stateful fake:
- **Two ingests of the stored pre-retired content read at once.** Both answer unchanged; nothing is written or refused.
- **B loses its claim to A, which stored the same changed pre-retired document.** B's re-read finds A's version, complete and equal, and B answers unchanged against it with `retiredVersion`.
- **B reads while A is storing a new pre-retired version.** The highest version is incomplete, so B writes; its version is the newest. Serial order A then B.

## Risks / Trade-offs

- **[Risk]** A highest version that was retired outside the ingest flows, while an older version is still the document, could make an ingest of that older content write again. → **Mitigation:** none needed. Writing is the safe direction, and it happens once: the new version is then the highest.
- **[Risk]** A pre-retired ingest that died mid-write leaves an incomplete highest version, so the next ingest writes even if its content is unchanged. → **Mitigation:** it writes once; after that the new complete version is the highest and the next ingest is unchanged. The #264 growth warning surfaces a uri that keeps growing.
- **[Trade-off]** The REST `data` gains one optional field. It is additive, like #264's two, and present only on this path.

## Migration Plan

No data migration. Pre-retired chunks stored since #264 carry `embeddingModel` and compare as usual. Pre-retired chunks stored before #264 lack it, so the first ingest of such a uri after this change still writes one more version, once, and the next one is unchanged.

Rollback is a redeploy of the previous image: every ingest of a pre-retired document writes again, and nothing stored needs undoing.

## Open Questions

None.
