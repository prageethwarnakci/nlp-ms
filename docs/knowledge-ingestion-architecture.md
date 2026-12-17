# Knowledge Base Ingestion Architecture

## Overview

The `/knowledge` endpoint doesn't just accept documents via REST API—it also queries documents that have been ingested through other channels (configured ingestors, K8s jobs, etc.). All ingested documents are stored in a unified **Qdrant vector database** and are searchable via the `/knowledge` endpoint.

---

## Document Ingestion Paths

```
┌─────────────────────────────────────────────────────────────┐
│                  Knowledge Base System                        │
└─────────────────────────────────────────────────────────────┘

                    ┌─── POST /api/v1/knowledge
                    │   (REST API - Real-time)
                    │
┌─────────────┬─────┴──────┬──────────────┬─────────────────┐
│             │            │              │                 │
│ HTTP REST   │ MCP Tool   │ K8s Job      │ Git Sync        │
│ API         │ (Direct)   │ (per ingest) │ (CronJob)       │
│ POST        │            │              │                 │
│             │            │              │                 │
└──────┬──────┴────────┬───┴──────────┬───┴────────────┬────┘
       │               │              │                │
       └───────┬───────┴──────┬───────┴────────────────┘
               │              │
         ┌─────▼──────────────▼────────┐
         │  Knowledge Ingestion Core    │
         │  (src/core/knowledge-*.ts)   │
         └────────────┬────────────────┘
                      │
         ┌────────────▼──────────────────────┐
         │  1. Delete existing chunks (URI)   │
         │  2. Chunk document (plugin)        │
         │  3. Generate embeddings (OpenAI)   │
         │  4. Initialize collection (Qdrant) │
         │  5. Store chunks with vectors      │
         └────────────┬──────────────────────┘
                      │
         ┌────────────▼──────────────────────┐
         │  Qdrant Vector Database            │
         │  Collection: "knowledge-base"      │
         │  • All chunks stored               │
         │  • Indexed for semantic search     │
         │  • Deduplicated by URI             │
         └────────────┬──────────────────────┘
                      │
         ┌────────────▼──────────────────────┐
         │  GET /api/v1/knowledge (Search)   │
         │  • Semantic search (embeddings)   │
         │  • Keyword fallback               │
         │  • Returns relevant chunks        │
         │  • Works for ALL ingested docs    │
         └────────────────────────────────────┘
```

---

## Ingestion Path Details

### 1. **REST API (Synchronous)**
```
POST /api/v1/knowledge
├─ Request: { content, uri, metadata }
├─ Process: Immediate ingestion
├─ Response: Returns chunksCreated count
└─ Use case: Ad-hoc document uploads
```

**Example:**
```bash
curl -X POST http://localhost:3456/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d '{
    "content": "Document content here",
    "uri": "https://github.com/org/repo/docs/example.md",
    "metadata": {"source": "github", "project": "myproject"}
  }'
```

### 2. **MCP Tool (Synchronous)**
```
manageKnowledge Tool
├─ Operation: ingest
├─ Process: Same as REST API
├─ Response: MCP format
└─ Use case: Claude/AI assistants
```

### 3. **K8s Ingestion Job (`job` mode: one Job per REST or MCP ingest)**
```
KNOWLEDGE_INGESTION_MODE=job (the mode the Helm chart sets)
├─ Trigger: a REST (POST/PUT) or MCP (manageKnowledge ingest) request
├─ Execution: the server creates one Job for that one document, from its own image
│             (src/core/knowledge-ingestion-job.ts), and waits for it
├─ Worker: src/jobs/knowledge-ingest-worker.ts, in the Job's pod
├─ Logs result: the worker's last pod log line is the JSON result the server reads
└─ Limit: at most 131,043 bytes of content per document (see below)
```

Job mode runs each ingest in its own pod, outside the server process; it is not a batch mode and it is not for large documents. The request still waits for the Job and gets its result, and a Job-mode ingest is bounded by the size limits below, which direct mode does not have.

**What the Job carries.** The Job is built by the server for each request; the chart does not render it. The document travels in environment values of the Job's one container, `knowledge-ingest`. The manifest the server builds for a small document (shown abridged: the pod template's labels, `automountServiceAccountToken: false` and the container's `imagePullPolicy` are left out, and so are the environment variables that do not carry the request: the plugin configuration, `EMBEDDINGS_PROVIDER` and the embeddings and API-key settings that the server's configuration adds; the document text and request id are example values):

```json
{
  "apiVersion": "batch/v1",
  "kind": "Job",
  "metadata": {
    "name": "kb-ingest-https-github-com-org-rep-88bed1ea3de40d7e",
    "namespace": "nlp-ms",
    "labels": {
      "app": "nlp-ms",
      "component": "knowledge-ingestion",
      "requestId": "rest_1797083741468_180d2ccd-deca-4e0e-88be-d1ea3de40d7e"
    }
  },
  "spec": {
    "backoffLimit": 1,
    "ttlSecondsAfterFinished": 300,
    "template": {
      "spec": {
        "restartPolicy": "Never",
        "containers": [
          {
            "name": "knowledge-ingest",
            "image": "nlp-ms:latest",
            "command": ["node", "/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-ingest-worker.js"],
            "env": [
              { "name": "KNOWLEDGE_INGESTION_URI", "value": "https://github.com/org/repo/blob/main/docs/example.md" },
              { "name": "KNOWLEDGE_INGESTION_CONTENT", "value": "Document text to ingest. ..." },
              { "name": "KNOWLEDGE_INGESTION_METADATA", "value": "{\"source\":\"github\"}" },
              { "name": "KNOWLEDGE_INGESTION_REQUEST_ID", "value": "rest_1797083741468_180d2ccd-deca-4e0e-88be-d1ea3de40d7e" }
            ]
          }
        ]
      }
    }
  }
}
```

*Capture note:* the manifest is the output of the real `buildKnowledgeIngestionJobManifest` for the uri, metadata and request id shown, with `KNOWLEDGE_INGESTION_JOB_IMAGE=nlp-ms:latest` and `KNOWLEDGE_INGESTION_PLUGIN_URL` set, run in a local process with no other embeddings or ingestion settings in its environment; the `"..."` shortens the content value, which was `Document text to ingest. ` four times.

**The text in those values.** Kubernetes reads an environment value in a Job as a template (`$$` becomes `$`, `$(NAME)` becomes a variable's value), so the server writes each `$` of the uri, the content and the metadata as `$$` and the worker reads exactly what was sent. A container's environment cannot hold U+0000, so an ingest whose content or uri contains one is refused with `INVALID_CONTENT` before any Job is submitted; see [Job mode: the text the Job carries](knowledge-restful-api.md#job-mode-the-text-the-job-carries).

**The size limit, and why.** One environment string of the Job's container, `NAME=value` and its terminating NUL, can take at most 131,072 bytes: that is the Linux kernel's limit on a single argument or environment string. A Job whose pod is over it cannot start. So Job mode accepts at most **131,043 bytes of content** (131,072 less `KNOWLEDGE_INGESTION_CONTENT`, the `=` and the NUL), counted in UTF-8 bytes, not characters, with each `$` counted as two because the Job writes it as `$$`. The metadata's JSON text (131,042 bytes) and the `uri` (131,047 bytes) are limited the same way, and so is the Job as a whole: the server submits it with client-side `kubectl apply`, which stores a copy of the Job, JSON-escaped, in an annotation, and the cluster takes at most 262,144 bytes of annotations on an object (each `<`, `>` and `&` takes six bytes in that copy). A request over any of these is refused with `INVALID_CONTENT` (a 400 on REST, the same code in the error result of the MCP tool) before the Job is submitted; see [Job mode: a byte limit](knowledge-restful-api.md#job-mode-a-byte-limit) for the error, its numbers and the order of the checks.

Before the limit, a larger document that passed the request's own validation and the character rules failed late with a 500 that named no cause, and which way it failed depended on the content and on the rest of the Job, not on the size alone. If the cluster took the Job, its pod could not start and the Job failed some seconds later. If the apply's copy of the Job in the annotation was over 262,144 bytes (plain text from about 260,000 bytes, text full of `<`, `>` and `&` much sooner), the cluster refused the Job at once.

The Job-size check assumes that the `kubectl` that runs the apply, the one in the `agentic-tools` plugin image, is built with Go 1.22 or later (kubectl v1.30 or later). The images built from this repository pin kubectl v1.36.0; a plugin image of your own (`plugins.agentic-tools.image.*` in the chart) must keep that requirement, and the same section says what an older `kubectl` does.

Direct mode and the git sync (path 4) are not limited by it. Direct mode keeps the character limit (`KNOWLEDGE_CONTENT_MAX_LENGTH`, 10,485,760 by default); the git sync does not go through the REST route or the MCP tool, where that limit is checked, so it has neither limit.

⚠️ **Known limitation:** Job mode cannot ingest a document over 131,043 bytes, for example the knowledge base's `vortex-intents.md` (168,658 bytes), which the git sync ingests in process.

### 4. **Git Sync CronJob (Helm-configured)**
```
Git Sync (recurring CronJob + post-install/post-upgrade hook Job)
├─ URL: GitHub/GitLab repository
├─ Path: basePath directory (every *.md file, recursively)
├─ Branch: main, v1.0, etc.
├─ Frequency: standard crontab schedule
├─ Cleanup: DELETE /knowledge/source/:id, or re-sync via .../reingest
└─ Use case: Git-based documentation
```

**Example (`charts/values.yaml`):**
```yaml
knowledgeSync:
  enabled: true
  sources:
    - name: kubernetes-docs               # used as metadata.sourceIdentifier
      repository:
        url: "https://github.com/kubernetes/website"
        branch: main
        secretRef: {name: nlp-ms-secrets, key: git-token}  # optional; omit for public repos
      basePath: "content/en/docs"
      schedule: "0 0 * * *"  # standard crontab syntax
```
Rendered by `charts/templates/kb-sync-cronjob.yaml` into a recurring
`CronJob` plus a post-install/post-upgrade hook `Job` (so the first sync
runs immediately on deploy, not just at the next scheduled tick). There is
no CRD or controller involved — the worker
(`src/jobs/knowledge-git-sync-worker.ts`) runs to completion and exits, like
any other Kubernetes batch job.

**Git credential flow (dev cluster setup):**

The KB git-sync CronJob (see `charts/templates/kb-sync-cronjob.yaml`) authenticates against the source repository using a token stored in the `nlp-ms-secrets` Secret's `git-token` key. That key is populated in a single step during cluster setup:

`main apply nlp-ms` (`scripts/nlp-ms.nu`) resolves the git token with precedence **`NLP_MS_GIT_TOKEN` → `GITHUB_TOKEN` → empty (optional)**, and creates the entire `nlp-ms-secrets` Secret out-of-band via `kubectl apply` (deliberately **not** Helm-owned — see the "Out-of-band secret management" comment in `scripts/nlp-ms.nu`) with all required keys in one call (as `kubectl create secret generic --from-env-file=/dev/stdin` fed through a pipe, so no value is in `kubectl`'s arguments; the dispatch secret is generated or kept from the cluster, never a constant, GitHub issue #500), including `git-token`, `auth-token`, `anthropic-api-key`, `openai-api-key`, `ai-provider-key`, `dispatch-token-secret`, `ic-ms-bearer-token`, and `id-ms-bearer-token`. This runs before the `helm upgrade` call, so the KB git-sync CronJob's post-install hook Job has a usable token on its very first run.

(Reconciled 2026-07-15: this used to be a separate two-stage flow — `main apply gitknowledgesource` pre-seeded just `git-token` with Helm-ownership-faking annotations so a later `helm upgrade --install` could "adopt" it, while `main apply nlp-ms` had Helm render the rest of the Secret directly via `--set`. That inconsistency — Helm owning the Secret via one path, an out-of-band script assuming ownership via another — was the root cause of a Secret-deletion bug on the `dot` dev cluster. Both scripts (`nlp.nu` and `scripts/deploy-dev-complete.sh`) now use the identical out-of-band philosophy, and `main apply gitknowledgesource` was removed.)

If neither `NLP_MS_GIT_TOKEN` nor `GITHUB_TOKEN` is set, the `git-token` key is written as an empty string and KB git-sync stays disabled until a token is added.

Verify all expected keys are present after setup:
```bash
$ kubectl get secret nlp-ms-secrets -n nlp-ms -o jsonpath='{.data}' | jq 'keys'
[
  "ai-provider-key",
  "anthropic-api-key",
  "auth-token",
  "dispatch-token-secret",
  "git-token",
  "ic-ms-bearer-token",
  "id-ms-bearer-token",
  "openai-api-key"
]
```

---

## Unified Query Interface

### All Documents Are Queryable

Regardless of **how** a document was ingested, it appears in the knowledge base:

```
GET /api/v1/knowledge?q=<search_term>
```

This query searches **ALL** documents:
- ✅ Documents from REST API (`POST /knowledge`)
- ✅ Documents from MCP tool (`manageKnowledge ingest`)
- ✅ Documents ingested through a Kubernetes Job (`job` mode)
- ✅ Documents from the Git Sync CronJob

**Example:**
```bash
# This searches ALL ingested documents regardless of source
curl "http://localhost:3456/api/v1/knowledge?q=kubernetes+deployment"

# Response includes chunks from:
# - API-uploaded docs
# - Git-synced docs
# - Batch-ingested docs
```

---

## Ingestion Pipeline Details

### Step 1: Read the Current Version (PRD #108 Milestone 6)
```typescript
// Query existing chunks for this uri WITHOUT deleting anything. A point with
// no version field defaults to version 1, per design.md Decision 4.
const existingChunks = await queryChunksByUri(uri, logger, requestId);
const activeChunks = existingChunks.filter((c) => (c.payload.lifecycleState ?? 'active') === 'active');
const currentActiveVersion = activeChunks.length > 0
  ? Math.max(...activeChunks.map((c) => c.payload.version ?? 1))
  : 0; // 0 means "no active version yet" -- a genuine first ingestion

// The version to TRY is one above the highest version of ANY existing point
// -- active or retired -- so it never reuses a rolled-back-over version's
// number. It becomes this ingest's own only when Step 4 claims it.
const newVersion = Math.max(0, ...existingChunks.map((c) => c.payload.version ?? 1)) + 1;
```

**Why:** Re-ingesting a document used to delete its old chunks outright before
writing the new ones -- a non-atomic delete-then-write with a window where the
uri had zero chunks if the write failed partway through, and no way to recover
the previous content. Reading (never deleting) the current version lets the
new version's chunks be written first, with the old ones only retired once the
new write is confirmed complete -- see Step 5.

### Step 2: Chunk Document
```typescript
// Plugin tool breaks document into semantic chunks. `version` is required --
// it becomes part of each chunk's point ID (Step 4), not just its payload.
const chunkResponse = await invokePluginTool(PLUGIN_NAME, 'knowledge_chunk', {
  content,     // Full document text
  uri,         // Document identifier
  version: newVersion,
});

// Returns: Array of chunks with metadata
// Example: 2500-char doc → 5 chunks of ~500 chars each
```

**Chunking Strategy:**
- Semantic boundaries (paragraphs, code blocks)
- Configurable chunk size
- Overlap for context preservation
- Preserves metadata with each chunk

### Step 2b: Stop When the Active Version Already Holds This Document (GitHub issue #264)

Chunking is deterministic: the same body always gives the same chunks, and each
chunk's `checksum` is the SHA-256 of its text. So before anything is embedded or
written, `ingestKnowledgeDocument` compares the chunks it would write with the
`uri`'s active version (`findUnchangedVersion`). The comparison covers each
chunk's whole payload except `version`, `ingestedAt`, `lifecycleState` and
`supersedesVersion`, which differ between any two writes. That is:

- the text and checksum, `chunkIndex` and `totalChunks` (so the chunk count and
  order);
- the frontmatter and the caller's `metadata`;
- the OKF fields;
- `embeddingModel`, the embedding service's `<provider>/<model>/<dimensions>`.

The checksum alone would miss a frontmatter or metadata change, and the vector
depends on the frontmatter (the embedding prefix) and the model, not only on the
text.

When every chunk is equal, the ingest writes nothing: no embedding, no point, no
lifecycle flip and no claimed version number. It answers success with
`chunksCreated: 0`, `chunkIds: []`, `unchanged: true` and `activeVersion`, and a
message that starts `Document unchanged: version <n> is already active with the
same content and metadata`. The REST answer's `data` carries `unchanged` and
`activeVersion` too. An ingest that writes carries neither field. The git-sync
summary counts such files in `filesUnchanged`, which is part of `filesProcessed`.

Only a settled `uri` is compared. It must have exactly one version with chunks
that are not retired, and that version must have one stored chunk for each new
chunk and none retired. Otherwise the ingest writes as before, and its cutover
(Step 5) settles the `uri`. Such a `uri` might have an ingest in flight, a
rollback half applied, or a partly retired or incomplete version.

**A document stored only as retired (GitHub issue #346).** A document whose
frontmatter declares `lifecycle-state: retired` (archival or historical content)
is stored retired while no version of its `uri` is active, so its `uri` has no
active version to compare with. When no chunk of a `uri` is active, the ingest
compares with the `uri`'s highest version instead (`findUnchangedVersion`): the
last document written for it. The comparison is the same, plus one rule: each
stored chunk must be in the lifecycle state its new chunk would be written in.
So a document that would be written active (it does not declare
`lifecycle-state: retired`) is never answered by a retired copy of itself.

- When every chunk is equal, the ingest writes nothing. It answers
  `unchanged: true` with `retiredVersion`, never `activeVersion`, since no
  version is active. Its message starts `Document unchanged: version <n> already
  holds the same content and metadata, retired as the document declares`. The
  REST answer's `data` carries `unchanged` and `retiredVersion`, and the
  git-sync summary counts the file in `filesUnchanged`.
- A changed document writes the next version, retired as it declares.
- Only the highest version is compared. A document that changes from A to B and
  back to A writes version 3 on the third ingest; a fourth ingest of A is
  unchanged.
- A highest version with a missing or extra chunk (an ingest still storing it,
  or one that stopped) is not compared, so the ingest writes.

The comparison is made from the read of each claim attempt (Step 4), so an
attempt that lost its claim decides again from its re-read. An unchanged ingest
writes nothing, so it cannot take a version number or refuse another operation's
guarded write.

Chunks stored before `embeddingModel` existed compare as changed. The first
ingest of each `uri` after the upgrade writes one more version, once.

There is no `force` option. An ingest of unchanged content always writes nothing.

### Step 3: Generate Embeddings
```typescript
// For each chunk, create numerical vector representation
for (const chunk of chunks) {
  // PRD #108 Milestone 5: high-signal OKF fields are folded into the
  // embedding input ONLY -- chunk.content itself (stored in the payload
  // below) is never modified.
  const embeddingInput = `${buildEmbeddingInputPrefix(frontmatter)}${chunk.content}`;
  const embedding = await embeddingService.generateEmbedding(embeddingInput);
  // embedding: Float array [0.15, -0.23, 0.89, ..., 0.42]  (768+ dimensions)
  
  // Store chunk WITH its embedding vector
  const payload = {
    content: chunk.content,
    uri: uri,
    metadata: metadata,
    embedding: embedding,  // ← enables semantic search
    chunkIndex: chunk.chunkIndex,
    totalChunks: chunk.totalChunks,
  };
}
```

**Embedding Service:**
- Uses OpenAI API (configurable)
- Converts text → dense vector
- Same dimensions for all embeddings (important for search)
- Cached for performance

**High-signal field fold (PRD #108 Milestone 5, design.md Decision 4).** Before
embedding, a short plain-text prefix built from the document's `domain`/`scope`/
`service` frontmatter fields is prepended to the chunk text, e.g.:

```
domain: load-balancer; scope: internal; service: load-balancing

<chunk body content>
```

Only these three fields are folded — they're topical signals (what the content is
*about*), which should influence vector similarity. `trust-level` and
`lifecycle-state` describe governance/freshness state, not subject matter, so they
stay metadata-only and are never folded into embedding input. A field the
frontmatter doesn't declare contributes no line at all (never an empty `field:`
line), and frontmatter-less content is embedded exactly as before, with no prefix.
The fold applies identically to every chunk of a document (all chunks share the
same top-level frontmatter). **No re-ingestion of the existing KB corpus is
performed as part of this change** — this only affects documents ingested/
re-ingested going forward; already-stored embeddings keep working, just without
this improvement until their document is next (re-)ingested.

### Step 4: Claim the Version, Then Store the Chunks
```typescript
// Initialize Qdrant collection if not exists
await invokePluginTool(PLUGIN_NAME, 'collection_initialize', {
  collection: 'knowledge-base',
  vectorSize: 1536,           // OpenAI embedding size
  createTextIndex: true,      // Enable keyword search too
});

// CLAIM the version: store the FIRST chunk only if no point with its id
// exists. chunk.id contains `newVersion` (uuidv5(`${uri}#v${newVersion}#${chunkIndex}`, ...),
// see Step 2), so if another ingest of the same uri already claimed this
// number, the point is there and nothing is written.
const claim = await invokePluginTool(PLUGIN_NAME, 'vector_store', {
  collection: 'knowledge-base',
  id: firstChunk.id,
  embedding,
  payload: { content, uri, metadata, chunkIndex, totalChunks,
             version: newVersion, lifecycleState: 'active',
             ...(currentActiveVersion > 0 ? { supersedesVersion: currentActiveVersion } : {}) },
  ifAbsent: true,             // result: { id, created: true | false }
});
// created: true  -> this version is ours; store the remaining chunks with plain upserts
// created: false -> a concurrent ingest claimed it: go back to Step 1 and
//                   try the next number (at most 5 attempts)
```

**Why a claim.** Two ingests of the same `uri` used to read the same existing
chunks, derive the same version, write the same point ids and overwrite each
other: one document silently lost, or a version holding chunks of both
(GitHub issue #246). Once the claim succeeds nobody else writes a point of
that version, so two overlapping ingests get different versions and each
version is one whole document. A lost claim is retried at the next version, so
the caller normally still gets a success; the chunk embeddings are computed
once, not once per attempt. The plugin makes the check and the write atomic
with a per-point lock; see Concurrent ingests of one uri below for what that
does and does not cover.

```typescript
// The remaining chunks: plain upserts (every id carries the claimed version).
await invokePluginTool(PLUGIN_NAME, 'vector_store', {
  collection: 'knowledge-base',
  id: chunk.id,
  embedding: embedding,
  payload: { /* as above */ }
});

// If any chunk in this loop fails to store, every already-written
// new-version point from this attempt -- the claimed first chunk included --
// is deleted (vector_delete by id) and the whole ingest returns an error.
// All of those ids are this ingest's own, so this cannot delete another
// ingest's points. The previous version (if any) is never touched.
```

A `vector_store` failure is read at both levels the plugin can report it: a
failed invoke, and an invoke that succeeded with a tool result of
`success: false`.

### Step 5: Retire the Previous Version (PRD #108 Milestone 6)
```typescript
// Only once every new-version chunk above has been stored successfully, read
// the uri AGAIN (the read from Step 1 is stale by now) and decide from that:
const latest = await queryChunksByUri(uri, logger, requestId);

// 1. A higher version that is complete and active exists (a concurrent ingest
//    that claimed a later number finished first): this ingest is superseded.
//    Its own chunks are retired and it returns the INGEST_SUPERSEDED error.
// 2. Otherwise retire every active chunk of a LOWER version, never a higher one:
await setChunksLifecycleState(
  latest.filter((c) => (c.payload.version ?? 1) < newVersion && (c.payload.lifecycleState ?? 'active') === 'active'),
  'retired', logger, requestId
);
```

A version is complete when the number of distinct chunk indexes stored for it
equals its `totalChunks`; a higher version that is still being stored (or whose
ingest stopped) never supersedes a finished one. If the re-read fails, the
ingest falls back to the read from Step 1 and still succeeds.

Retiring is a payload-only flip, not a delete: the plugin's
`vector_update_payload` replaces the chunk's payload with the one it was read
with, `lifecycleState: "retired"`, and keeps its vector. It never creates a
point: a chunk deleted after the cutover read it stays deleted (GitHub issue
#278, see A delete beside a flip below). A failure here does not fail the
overall ingest: the new version is already live and correct, so a stuck
retirement is an accepted brief window (see Risks below), not a data-loss
condition.

**Never a window with zero active chunks.** Because the new version is written
*before* the old one is retired, a `uri` with existing content always has at
least one active version's chunks searchable, even if the process crashes
between Step 4 and Step 5.

**Risk — a stuck retirement.** If Step 5 never runs (crash, or a swallowed
failure), the previous version stays `active` alongside the new one. Default
search (which excludes only `lifecycleState: "retired"` chunks) may then
transiently return content from both versions for that `uri` until the
retirement completes, the reconciler CronJob converges the `uri` (within about
15 minutes by default, see Reconciling a stuck cutover below), or a later
re-ingestion retires every currently-active chunk again. No content is lost or
orphaned either way.

---

## Search Process

When you call `GET /api/v1/knowledge?q=kubernetes`:

```
┌─────────────────────────────────────┐
│ User Query: "kubernetes deployment" │
└────────────┬────────────────────────┘
             │
    ┌────────▼──────────────┐
    │ Generate Query Vector │
    │ (Same model as chunks)│
    └────────┬──────────────┘
             │
    ┌────────▼─────────────────────────────────────┐
    │ Search Qdrant for similar vectors            │
    │ • Vector similarity (cosine distance)        │
    │ • Returns chunks sorted by relevance score   │
    │ • Fast (O(log n) with indexing)             │
    └────────┬──────────────────────────────────────┘
             │
    ┌────────▼──────────────────────┐
    │ Combine Results               │
    │ • Semantic matches (vector)   │
    │ • Keyword matches (BM25)      │
    │ • Deduplicate               │
    └────────┬───────────────────────┘
             │
    ┌────────▼─────────────────────────────────┐
    │ Return Top-N Chunks                     │
    │ • Content & URI for each result        │
    │ • Relevance score (0-1)                │
    │ • Chunk position in original document  │
    └───────────────────────────────────────────┘
```

---

## Frontmatter Extraction (PRD #108 Milestone 1)

`splitFrontmatter()` (`src/core/frontmatter.ts`) parses and separates a document's leading YAML
frontmatter block from its body **before** chunking — chunk 0 no longer contains the raw
frontmatter text mixed into the first chunk's embedding input. Content with no frontmatter block
at all is chunked exactly as before, unaffected. `extractFrontmatter()` provides frontmatter-only
extraction for callers (e.g. `scripts/validate-kb-frontmatter.ts`) that don't need the split body.

## OKF Frontmatter Schema and Ingestion-Time Validation (PRD #108 Milestone 2)

Every document's frontmatter follows an OKF-inspired convention with per-field requiredness rules
(`type` always required; `scope` required for every document; `service` required only for
`type: intent-resolution-config`; `trust-level`/`lifecycle-state`/`constraints`/`okf-version`
optional with documented defaults). See the `im` submodule's
[`baseline/nlp-kb/README.md`](https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/README.md#metadata-convention-okf-inspired-frontmatter)
"Metadata Convention" table for the authoritative field-by-field reference — it is the single
source of truth for this schema, not duplicated here, so the two can't drift out of sync.

**Enforcement:** `validateFrontmatter()` (`src/core/frontmatter.ts`) runs against every document
with a frontmatter block at **ingestion time** — not just in CI's `validate:kb-frontmatter` check —
via `ingestKnowledgeDocument()` (direct/REST path) and `manageKnowledge`'s job-mode ingest path
alike, both before any chunk is chunked, embedded, or written. A document that fails validation is
rejected with an error naming the invalid field(s); no chunks are written, and any previously
ingested version at the same `uri` is left untouched. Content with no frontmatter block is not
subject to this schema at all — it's ingested exactly as before Milestone 2.

## Structured OKF Payload Fields (PRD #108 Milestone 3)

`buildOkfPayloadFields()` (`src/core/knowledge-ingestion.ts`) promotes `domain`, `scope`, `service`,
`trust-level`, `lifecycle-state`, and `constraints` from a document's frontmatter to first-class,
top-level Qdrant payload keys on every chunk (`domain`, `scope`, `service`, `trustLevel`,
`lifecycleState`, `constraints`) — not buried inside the generic `metadata` object, so they're
directly filterable by Qdrant's own payload-index machinery rather than requiring a JSON-path query
into `metadata`. `trustLevel`/`lifecycleState` fall back to their documented defaults
(`authoritative`/`active`) when frontmatter is present but doesn't declare them; a field the
frontmatter genuinely omits (e.g. `constraints`) is absent from the payload entirely, never `null`.
Frontmatter-less content gets none of these fields. This is what Milestone 4's structured filtering
(below) and Milestone 6's version-aware `lifecycleState` transitions (further below) both build on.

---

## Structured Metadata Filtering (PRD #108 Milestone 4)

Alongside pure vector similarity, `askQueries` (`POST /api/v1/nlp/queries`) and the
`manageKnowledge` tool's `search` operation accept an optional `metadataFilter` that
constrains results by the OKF fields Milestone 3 stored as first-class Qdrant payload
keys — independent of, and combinable with, the existing `uriFilter`:

- **Exact-or-set match** on `domain`, `scope`, `service`, `trustLevel`, and
  `lifecycleState` (e.g. `{ "domain": "network" }` or `{ "domain": ["network",
  "connectivity"] }`).
- **Numeric range predicates** (`gte`/`lte`/`gt`/`lt`) on any declared `constraints.*`
  field (e.g. `{ "constraints": { "availability": { "gte": 0.99999 } } }`).
- Multiple predicates compose as **AND only** — no OR/NOT support. An unknown field or
  malformed value is rejected with a controlled `INVALID_FILTER` error before any
  Qdrant query is made.
- Documents with `lifecycleState: "retired"` are **excluded from every search by
  default**, whether or not a `metadataFilter` is given — pass `lifecycleState:
  "retired"` explicitly to retrieve them anyway (e.g. for an audit tool).

**No authorization guarantee.** `metadataFilter` is filtering, not access control — any
caller can filter on any `trustLevel`/`scope` value today. This repo's auth model is a
single shared bearer token with no per-consumer identity or role concept, so there is
nothing to authorize a filter value against yet. Do not assume filtering on
`trustLevel: "authoritative"` (or any other value) implies the caller is entitled to see
that content — a real authorization mechanism is a follow-up, not something this
milestone builds. See `openspec/specs/okf-metadata-filtered-search/spec.md` for the full
contract, and `openspec/changes/archive/2026-09-10-okf-metadata-filtered-search/design.md`
for the reasoning behind this deferral.

`resolveIntent`'s internal knowledge-base lookups do not construct a `metadataFilter`
themselves in this milestone — neither of its two KB-search call sites has a reliable
domain signal available before the search runs, so no filter is derived automatically.
This is a known, tracked gap (see the design doc's Decision 5), not an oversight.

---

## Hybrid Retrieval Reranking (PRD #108 Milestone 5)

`searchKnowledgeBase()` (used by both `askQueries` and `manageKnowledge`'s `search`
operation) reranks its vector-similarity candidate set against the original query using
the already-configured AI provider, after the Qdrant `vector_search` call and before
results are returned:

- On success, every returned chunk gets a `rerankScore` (`0`–`1`) and the response is
  sorted descending by it — `score` (the original vector-similarity value) stays present
  alongside it.
- **Fail-open.** Any failure — a timeout (bounded at `RERANK_TIMEOUT_MS`, 30000ms), an AI
  provider error, a missing/unreadable rerank prompt, or a response that fails exact
  validation against the candidate ID set (missing/duplicate/unknown ID, a non-numeric or
  out-of-range score) — falls back to the original vector-similarity-ordered results with
  **no** `rerankScore` field on any chunk, and logs a warning so the fallback is observable.
  There is no partial-credit path: a response covering all-but-one candidate is treated
  identically to a full failure, never a partial reorder — a caller can always tell,
  from the field's mere presence, whether reranking ran for a given response.
- **The AI sees short keys, not chunk ids.** The rerank prompt (`prompts/knowledge-rerank.md`)
  lists the candidates under per-request keys `c1`, `c2`, … `cN`, in vector-similarity order,
  and the AI answers `[{ "id": "c1", "score": … }, …]`. `rerankCandidates` maps each key back
  to its chunk id; no chunk id is in the prompt. The exact validation above applies to these
  keys: an unknown key (including a chunk id copied back in place of its key, or a key
  spelled differently, such as `C1` or `c01`), a missing key or a duplicate key fails the
  whole rerank. Keys are numbered per call and mean nothing outside it, so the warning for
  a missing key names its chunk id too. Before this (GitHub issue #348) the prompt showed
  each chunk's full UUID and asked the AI to copy it back, and one mistyped UUID out of ten
  was enough to lose the whole rerank.
- **A timed-out call is aborted.** When `RERANK_TIMEOUT_MS` elapses, `rerankCandidates`
  aborts the in-flight provider call through the optional `abortSignal` of
  `AIProvider.sendMessage` (`options.abortSignal`, an optional fourth parameter), and the
  search stops waiting at the same moment and falls back to vector order as above
  (GitHub issue #242, item 3). `VercelProvider` passes the signal to the AI SDK's
  `generateText`, which also stops its own retries; `HostProvider` forwards it inside the
  options record it hands to its sampling handler; `NoOpAIProvider` ignores it. A call that
  finishes in time, errors, or returns an invalid response is not aborted by the timeout,
  and the timer is cleared once the call settles. Every existing caller and test double of
  `sendMessage` is unaffected, because the parameter is optional.
  - **Limitation:** aborting is a request, not a guarantee. A provider that ignores the
    signal still runs on after the search has moved on, and keeps consuming provider time
    and cost. The search itself is never held by it, because the timeout race stays as a
    backstop. What the host's sampling handler does with the option is outside this
    repository.
- **`RERANK_CANDIDATE_CAP` (20).** When the caller's `limit` exceeds this cap, reranking
  is skipped entirely for that call — no AI provider call is made, the response returns
  exactly what it does without this milestone (up to `limit` results, vector-similarity
  order, no `rerankScore`). This guarantees a single coherent contract per response
  (every chunk has `rerankScore`, or none do) and never reduces a caller's requested
  result count. `resolveIntent`'s internal `limit: 40` lookups
  (`intentRegexResolution` in `src/tools/intent-resolution.ts`) are exempt for exactly this reason — they treat all
  40 results as an equally-weighted candidate pool for downstream pattern matching, not
  a "top result matters most" relevance consumer, so skipping reranking for them costs
  nothing.
- **Not surfaced through `askQueries`.** `askQueries`'s `KnowledgeAskChunk` response
  shape only ever forwards `{content, uri, score}` — it does not include `rerankScore`,
  even though reranking runs internally on its `searchKnowledgeBase()` call (within the
  cap). This is out of this milestone's scope: extending `askQueries`'s output contract
  is a separate decision, not something this change makes implicitly. `rerankScore` is
  currently only observable via `manageKnowledge`'s `search` operation / `GET
  /api/v1/knowledge`.
- **Cost/latency trade-off.** Every `searchKnowledgeBase()` call within the cap makes an
  additional AI provider call (skipped when there are 0 or 1 candidates — nothing to
  reorder). No dedicated reranking model/API (e.g. Cohere Rerank, a cross-encoder) is
  used — this reuses the existing `AIProvider` abstraction and prompt-based JSON
  extraction pattern already used elsewhere in this codebase.

See `openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/design.md` for the
full set of decisions, alternatives considered, and known limitations. That design accepted
that the underlying AI provider call was not cancelled on timeout, because `AIProvider` had
no cancellation primitive; the optional `abortSignal` described above, added by the OpenSpec
change `cancel-kb-work-when-caller-moves-on`, closes that gap for every provider that
honors the signal and leaves it open only for one that ignores it.

---

## Document Lifecycle Versioning and Rollback (PRD #108 Milestone 6)

Re-ingesting a `uri` no longer replaces its content in place — every ingestion
whose content differs from the `uri`'s active version writes a **new version**
and retires the previous one, per the two-phase cutover in Ingestion Pipeline
Details above. An ingestion of content the active version already holds writes
nothing and answers `unchanged: true` (Step 2b, GitHub issue #264), and so does
an ingestion of a pre-retired document that the `uri`'s retired highest version
already holds (Step 2b, GitHub issue #346). Every
version's chunks stay in Qdrant indefinitely (no pruning in this milestone — see
Risks below), so a document's full history is always recoverable.

- **`version`** (positive integer, starts at 1) and **`supersedesVersion`**
  (the version number a new version replaces, absent on a document's first
  ingestion) are first-class Qdrant payload fields, alongside the existing
  `lifecycleState`.
- A point written before this milestone has no `version`/`lifecycleState`
  field at all — it is treated as `version: 1, lifecycleState: "active"` at
  read time (design.md Decision 4). No backfill migration writes this default
  onto existing points; the default is applied wherever a point's version is
  inspected (version-listing, rollback-target lookup, computing the next
  version to write).

**List a document's version history:**
```bash
curl -s -G "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/versions" \
  --data-urlencode "uri=https://github.com/org/repo/blob/main/docs/guide.md" \
  -H "Authorization: Bearer my-secret-token" | jq .
```
```json
{
  "success": true,
  "data": {
    "uri": "https://github.com/org/repo/blob/main/docs/guide.md",
    "versions": [
      { "version": 1, "lifecycleState": "retired" },
      { "version": 2, "lifecycleState": "retired" },
      { "version": 3, "lifecycleState": "active" }
    ],
    "message": "Found 3 version(s) for URI"
  }
}
```
A version's `lifecycleState` is `"active"` if any of its chunks are currently
active — normally exactly one version is active at a time; more than one
showing as active reflects the accepted brief-cutover-window risk above, not a
bug.

**Roll back to a prior version, with no content re-supply:**
```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/rollback \
  -H "Content-Type: application/json" -H "Authorization: Bearer my-secret-token" \
  -d '{"uri": "https://github.com/org/repo/blob/main/docs/guide.md", "version": 1}' | jq .
```
```json
{
  "success": true,
  "data": {
    "uri": "https://github.com/org/repo/blob/main/docs/guide.md",
    "activeVersion": 1,
    "previousActiveVersion": 3,
    "message": "Rolled back to version 1"
  }
}
```
Rollback reuses the exact same payload-flip mechanism as the ingestion
cutover, just in reverse: the target version's already-stored chunks (vectors
and all) are flipped to `active` *first*, then whatever was previously active
is flipped to `retired` — never a window with zero active chunks. No document
content is re-supplied or re-embedded; a rollback to a version number that
doesn't exist for the given `uri` is rejected with a `404 VERSION_NOT_FOUND`
error and modifies nothing. A rollback that overlaps an ingest, the reconciler
or another rollback of the same `uri` is ordered against them by the plugin's
write guard: see Lifecycle operations beside each other below (GitHub issue
#263).

**Non-goals (this milestone):**
- **Concurrent-writer safety.** Two simultaneous re-ingestions of the same
  `uri` racing each other are not guarded against — this repo's existing
  ingestion path (a single git-sync worker, or a single `manageKnowledge`
  caller) has no such guard today. What happens when they do race is under
  Known limitations below.
- **Pruning old versions.** Every version's chunks persist indefinitely. Deletion
  of retired versions is deferred, with a trigger and a default policy recorded:
  see Growth of a uri and the per-uri read limit below (GitHub issue #264).
- **`deleteByUri`/`deleteAll` semantics are unchanged** — those remain hard
  deletes of every chunk (any version), unrelated to the active/retired
  lifecycle this milestone adds for re-ingestion.

**Known limitations (GitHub issue #242):**
- **A stopped ingest can leave a partly written new version.** The previous
  version is retired only after every new chunk is stored (Step 5), so a worker
  that is stopped part-way through Step 4 leaves some chunks of the new version
  stored while the previous version is still active. In `job` ingestion mode
  the runner deletes the ingestion Job when its wait times out or a status
  query fails, and the worker exits at once on `SIGTERM` (see
  [Knowledge Ingestion Job Wait](troubleshooting.md#knowledge-ingestion-job-wait)),
  so an ingest in that mode can be stopped on purpose; a crash or an evicted
  pod stops one the same way. The reconciler (Reconciling a stuck cutover
  below) retires such a partly written version once it is older than the grace
  period, and converges a cutover that stopped with two versions active.
  Retention of retired versions is what remains of item 2 of GitHub issue #242
  and is still open. (The guard for concurrent writers of one `uri`, the third
  part of that item, is GitHub issue #246: see Concurrent ingests of one uri
  below.)
- **Version numbers are unique and increasing, not consecutive.** A version
  that an ingest claimed and then failed to finish (or was stopped before it
  finished) is never reused, so the numbering can have gaps. Nothing depends on
  consecutive numbers: `rollback` takes an explicit version and `listVersions`
  lists the numbers that exist.

See `openspec/changes/archive/2026-09-18-okf-document-lifecycle-versioning/design.md` for the
full set of decisions and alternatives considered.

---

## Concurrent ingests of one uri (GitHub issue #246)

Two ingests of the same `uri` can overlap: a manual `PUT` while a source sync
re-ingests the document, or two `PUT`s at once. In `job` mode every ingest is
its own Kubernetes Job, so the overlap lasts for the whole embedding phase of
the Jobs. The guard (OpenSpec change `guard-concurrent-kb-ingest-versions`)
works like this:

1. Each ingest **claims** its version number by storing its first chunk with
   `vector_store { ifAbsent: true }` (Step 4). Exactly one of the ingests that
   picked the same number wins; the others re-read the uri, pick the next
   number and claim that, at most 5 attempts.
2. The **cutover** is ordered by version (Step 5): an ingest retires only the
   active versions lower than its own, and the highest complete version ends up
   active whichever ingest finishes first.

What each caller gets (a conflict's body is built from the code and an allow-list of its fields, never the worker's own message or its other fields, in both ingestion modes, GitHub issue #480; the payload is described in [RESTful Knowledge Base API](knowledge-restful-api.md#response-format)):

| Situation | Caller receives | What is stored |
|---|---|---|
| The claim is lost, a later attempt wins (the usual case) | success | the document, at the later version |
| The claim is lost 5 times in a row | error code `INGEST_VERSION_CONFLICT`, HTTP 409, with a fixed message; retry is safe | nothing |
| The ingest finishes but a concurrent ingest that claimed a later version already completed | error code `INGEST_SUPERSEDED`, HTTP 409, with `version`, `currentVersion` and `retired` in the error details, and a fixed message (the numbers are not in it) | the document, as a retired version that a rollback can restore |
| The ingest finishes but its version was retired while it was being stored (a rollback of the `uri` ran meanwhile, GitHub issue #263) | error code `INGEST_SUPERSEDED`, HTTP 409; `currentVersion` is the version the rollback restored | the document, as a retired version that a rollback can restore |
| The plugin does not support `ifAbsent` (a plugin older than the server) | a controlled error naming insert-if-absent, HTTP 500 `INGEST_ERROR` | nothing, or at most the first chunk of the attempted version, which the next ingest retires |

The success response, the request body and the paths are unchanged; the two
codes are the only addition, on the existing error envelope. In `job` mode the
worker ends normally (exit status 0) after printing a result that carries one of
the two codes, so the Job completes, the Job controller does not run the ingest
a second time, and the caller receives the code; every other failure still exits
1.

**Limits of the guard.**
- The check-and-write of a claim is atomic inside **one plugin process**: every
  ingest path (direct mode, the ingestion Job and the git-sync CronJob) reaches
  Qdrant through the `agentic-tools` plugin, and the chart runs it as a single
  replica. It does not hold if the plugin is scaled beyond one replica or
  during a rolling update of the plugin Deployment, when the old and the new pod
  run side by side: two claims for one version can both succeed for that
  window, which is the behavior from before the guard. Closing it needs a
  database-side insert-only write, and that alone is not enough. Qdrant 1.17
  added an insert-only upsert mode. PR #298 measured it on 1.17.1: it inserts a
  missing point and leaves an existing one unchanged, atomically across
  connections, but its response is the same whether or not it inserted the
  point. So the plugin's `storeIfAbsent` would still need a read-back that tells
  its own write from another writer's (rows N1 to N8 of
  [the design of `reconciler-dry-run-totals`](../openspec/changes/archive/2026-12-04-reconciler-dry-run-totals/design.md)).
  **Decision (2026-12-04, GitHub issue #330): the chart stays on Qdrant
  v1.15.5.** The measured insert-only mode does not remove the read-back, and no
  other benefit of moving has been identified, so this window stays a known
  limitation.
- The plugin must be deployed at the same version as the server, or earlier
  (the chart does this). A server newer than its plugin fails ingests closed.
- A cutover that cannot finish (the re-read of the uri fails, or a retire of a
  lower version fails) does not fail the ingest: its version is stored and
  correct, so it returns success and logs a warning, and two versions can stay
  active until the reconciler converges the `uri` (Reconciling a stuck cutover
  below) or the next ingest of it, whose cutover retires every lower active
  chunk. This is the same "stuck retirement" as above.
- A stopped ingest leaves a partly written version until the reconciler retires
  it, and retired versions are not pruned: see the known limitations above
  (GitHub issue #242).

---

## Lifecycle operations beside each other (GitHub issue #263)

Three operations flip chunks of a `uri` between `active` and `retired`: the
ingest cutover (Step 5), `rollback`, and the cutover reconciler (below). Each
plans from a read of the `uri` and then writes one chunk at a time. Before
GitHub issue #263 every flip was an unconditional write, so one operation could
land between another's read and its writes and undo it: a rollback beside the
reconciler or beside an ingest could end with no active version or a partly
visible one, and two rollbacks with two active versions, while every caller
was told it succeeded.

**The write guard** (OpenSpec change `make-kb-lifecycle-flips-conditional`). The
plugin's `vector_query` takes an optional `guard` (a key; the server passes the
`uri`) and then answers with a `guardToken` beside `data`. Its `vector_store`
takes an optional `guard: { key, token }` and then stores the point only while
that token is still the key's current one: the answer is `stored: true` with the
next `guardToken`, or `stored: false` and nothing written. Every guarded write
gives the key a new token, so a write planned from a read is refused once any
other guarded write of that `uri` has happened since the read. Reads change
nothing. Without `guard` both tools behave and answer exactly as before.

A guard on the written chunk alone would not be enough: when a rollback is
undone, the chunk wrongly retired is still active and unchanged since it was
read; what changed is the other version. Qdrant v1.15.5 has a per-point
conditional write, but no write conditioned on other points and no
multi-point transaction, so the guard is kept per `uri` in the plugin. The
measurements and the alternatives are in the design of that change.

What each operation does with it:

| Operation | When a write is refused | Against a plugin older than the server |
|---|---|---|
| `rollback` | reads the `uri` again and restores the version again, at most 5 attempts; after that it fails with a message that the `uri` kept changing and the rollback may be partly applied (HTTP 500 `ROLLBACK_ERROR`) | writes nothing and fails with a message that names the plugin as older than the server (HTTP 500 `ROLLBACK_ERROR`) |
| Ingest cutover | reads the `uri` again and decides again, at most 5 attempts; a read that shows only retirements since the read before it (fewer chunks active, none newly active) does not count as one (GitHub issue #283, see below); after that its last decision stands and a warning says which flips were not made (the reconciler finishes a stuck cutover) | stores its version and retires nothing (since GitHub issue #278), logs one warning, and returns its usual success: two versions stay active until the plugin is updated and the reconciler, or the next ingest, retires the lower one |
| Reconciler | stops, writing nothing more; the `uri` is `skipped` as `changed-concurrently` and the next run decides | writes nothing for the `uri`; it is `skipped` as `unguarded-plugin` with a warning |

An ingest whose own version was retired after it stored it, while another
version is active (a rollback ran while it was being stored), **stands down**:
it retires the rest of its own chunks, touches no other version, and returns
`INGEST_SUPERSEDED` (see Concurrent ingests of one uri above), so the rollback
stands. An ingest that stored its document as retired (a first ingest whose
frontmatter declares `lifecycle-state: retired`) never retires another version.

**Two cutovers that overlap** (GitHub issue #283, OpenSpec change
`close-concurrent-cutover-two-active`). When two ingests of one `uri` finish
together, both cutovers only retire: the higher version retires every lower
active chunk, and the lower, superseded one retires its own chunks. Each guarded
write gives the `uri` a new token, so the two refuse each other's writes, and the
one refused reads again. Two rules keep that from ending with two versions active:
- A read after a refused write does not count toward the 5 attempts when it shows
  fewer chunks of the `uri` active than the read before it, and none active that
  was not active before. Only retirements (or deletes) happened in between, which
  is progress toward one active version. The read is logged at info. Any other
  read counts, so a cutover that keeps losing to a rollback's activations or to
  new versions still gives up after 5. Each such free read sees fewer active
  chunks than the one before, so the cutover still ends.
- A superseded ingest does not retire again its own chunks that its read already
  shows retired. A write that changes nothing still gives the `uri` a new token,
  so it would refuse the other cutover's next write for nothing.

Before this, each refusal cost an attempt. A cutover whose five writes each lost to
the other's retirements gave up with its flips not made, which left version 1
retired and versions 2 and 3 both active once in CI.

An ingest run as a Kubernetes Job logs at INFO, with every line on standard
output, before its result line and never after it (the server takes the last
line of the pod log as the result). The lines above (a refused write, a read
that does not count, standing down, losing every attempt) are therefore in the
Job's pod log. When a CI integration run fails, CI keeps those logs as an
artifact; see [A failed integration job in CI](troubleshooting.md#a-failed-integration-job-in-ci).

**A delete beside a flip** (GitHub issue #278, OpenSpec change
`stop-lifecycle-flips-recreating-deleted-chunks`). No delete goes through the
guard: `deleteByUri`, the git-sync worker's delete of a document no longer in
its repository, the REST delete of a source and `deleteAll` read the points and
delete them. A delete can therefore land between a flip's read and its write.
Every flip is written with the plugin's `vector_update_payload`, which replaces
the payload of a point that exists and never creates one: Qdrant answers 404 for
a missing point and writes nothing, and decides that when it applies the update,
in the same order as its deletes, so this holds against any delete from any
process. (Before, the flip was `vector_get` and an upsert with `vector_store`,
which brought the deleted chunk back, as `active` when a rollback was activating
it.)

| Operation | When a chunk it flips was deleted after its read |
|---|---|
| `rollback` | a deleted chunk of the version being restored: it reads the `uri` again (within its 5 attempts) and, when the version is gone, answers that the version does not exist, or, when only part of it is gone (a delete still running), that it does not exist whole any more and whether anything was written (REST: HTTP 404 `VERSION_NOT_FOUND` for both); a deleted chunk of the version being retired: nothing to do, the rollback succeeds |
| Ingest cutover | the deleted chunk stays deleted and is not counted as a chunk it could not retire; the ingest succeeds |
| Reconciler | nothing is written for it and it is not counted; the `uri` is `skipped` as `changed-concurrently` and the run does not fail, also when the delete removed the winner before the chunk the reconciler retired |

A plugin older than the server does not have `vector_update_payload` and
answers it with `UNKNOWN_TOOL`, writing nothing. The server then makes no flip
at all (see the last column of the table above) rather than the upsert such a
plugin could make, which is what could recreate a deleted chunk.

**Limits of the guard.**
- It is atomic inside **one plugin process**, the same limit as the claim of
  concurrent ingests: the tokens are in the plugin's memory and the chart runs
  one replica. A plugin restart drops every token, so an operation in flight has
  its next write refused and reads again. During a rolling update of the plugin
  the old and the new pod run side by side: a write that reaches the pod that
  did not issue its token is refused, not applied, but two operations whose
  calls reach different pods are not ordered against each other for that window.
- The plugin keeps the tokens of at most 10000 `uri`s; the least recently used
  is dropped first, and an operation holding a dropped token reads again.
- Deploy the plugin first (the chart deploys both at one version). Either order
  is safe: a server older than the plugin never sends `guard` or calls
  `vector_update_payload` and gets the answers it always got (its flips can
  still recreate a chunk deleted under them, as before); a server newer than the
  plugin detects the missing token or the missing `vector_update_payload` and
  writes no flip: `rollback` and the reconciler fail closed, and the cutover
  leaves the lower version active until the plugin is updated.

---

## Reconciling a stuck cutover (GitHub issue #242)

A cutover can stop with two versions of one `uri` active: the re-read or a retire
of Step 5 failed (the ingest still returned success), a superseded ingest could
not retire itself, or a writer died part-way. Search then returns the chunks of
both versions. The reconciler (OpenSpec change `reconcile-stuck-kb-cutover`)
converges such a `uri` to exactly one active version, the highest complete one,
without waiting for another ingest of it.

**Where it runs.** A CronJob, `<release>-kb-reconcile`
(`charts/templates/kb-reconcile-cronjob.yaml`), enabled by default, running
`dist/jobs/knowledge-reconcile-worker.js` from the server image. The ingest does
not call it, so a failure of the reconciler cannot turn a successful ingest into
an error. The options that were compared (an immediate retry in the ingest, a
check at search time, a sweep, an admin trigger) and why a sweep won are in
`openspec/changes/archive/2026-12-04-reconcile-stuck-kb-cutover/design.md`, decision D1. It adds no
REST path, request body or MCP tool schema.

**One sweep.** It reads the knowledge base's non-retired chunks page by page
(10000 chunks a page, at most 100 pages), groups the chunks of all pages by
`uri`, takes the `uri`s whose non-retired chunks span two or more versions, and
only then re-reads each of those `uri`s and decides from that read. A `uri` whose
version 1 is on one page and version 2 on another is found the same way. The
pages are Qdrant's own scroll: the plugin's `vector_query` takes an optional
`offset` (`null` for the first page) and then answers with `nextOffset`, the
offset of the next page, or `null` at the end (GitHub issue #266, OpenSpec change
`page-the-cutover-reconciler-scan`). For each `uri` the reconciler decides:

| Version of the `uri` | What the reconciler does |
|---|---|
| The highest **complete** version that has a non-retired chunk (the winner) | Nothing: it is never written |
| Any other version that is complete | Retired |
| Any other version that is incomplete and whose newest `ingestedAt` is more than the grace period old | Retired (its writer is presumed dead) |
| Any other version that is incomplete and not older than the grace period, or whose age is unknown | Left alone (its writer may still be writing; this includes a concurrent ingest that claimed a later version) |
| No version is complete | Nothing is retired: an incomplete version never wins |
| The winner itself already has a retired chunk | Nothing is retired: a rollback is in flight or stopped half way, and retiring the lower version now would leave a truncated document. The `uri` is reported skipped and a warning says to run the rollback again |

"Complete" is the definition the ingest cutover uses (`isVersionComplete`, one
shared function): the number of distinct chunk indexes stored for the version
equals its `totalChunks`, and they are 0 to `totalChunks - 1`, counting chunks of
any lifecycle state. A `uri` whose newer versions are all retired (after a
rollback) is left as it is.

**It only retires.** Retiring is the same payload-only flip as Step 5. The
reconciler never deletes a point, never sets a chunk to `active`, never writes
the winner or a chunk that was already retired when it was last read, and a
retire changes nothing but `lifecycleState`. Running it again changes nothing,
and two runs at once flip the same chunks to the same value, so they end in the
same state.

**Beside a rollback.** The reconciler retires one chunk at a time and, right
before each write, reads the `uri` again, with the plugin's write guard, and
plans again: it stops, writing nothing more, when the winner is no longer the
same (a rollback to the older version completed), skips a chunk someone else
already retired, and writes from the fresh payload with the guard token of that
read, so the write is refused if a rollback or a cutover wrote the `uri` after
the re-check (Lifecycle operations beside each other above, GitHub issue #263).
A `uri` whose winner already has a retired chunk is left alone. After its last
write, a run that left no active chunk at all (possible only through a write a
plugin older than the server made without the guard) logs an error with the
`requestId` and the `uri` and fails the Job; it never activates anything to
repair that, the data is intact and a `rollback` restores it.

**Values** (`charts/values.yaml`, `knowledgeReconcile`):

| Value | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Render the CronJob (it also needs the `agentic-tools` plugin enabled) |
| `schedule` | `*/15 * * * *` | A stuck cutover is converged within about one period |
| `graceSeconds` | `3600` | An incomplete version older than this is presumed dead. A version's age is the newest `ingestedAt` among its chunks, a time set once per ingest, so it must be longer than a whole ingest (the ingest Job times out at 600 seconds) |
| `dryRun` | `false` | Plan and log, write nothing; the `uri`s it would retire are counted as `wouldConverge`, never as `converged`. Set `--set knowledgeReconcile.dryRun=true` (`nlp-ms.knowledgeReconcile.dryRun` when the chart is the `nlp-ms` subchart of the stack, as `scripts/deploy-dev-complete.sh` sets `nlp-ms.knowledgeSync.*`) for the first run on an existing cluster |

**What a run reports.** One JSON line on standard output and a log line for each
decision, with the `requestId` (`kb-reconcile_<time>`) and the `uri`.

| Field | Meaning |
|---|---|
| `scannedChunks`, `uris` | Non-retired chunks read, and distinct `uri`s among them |
| `scanPages` | Pages of the scan that were read and used |
| `scanTruncated` | The scan stopped before the end of the knowledge base, so `uri`s beyond it were not seen in this run; a warning gives the `reason` (see Limits) |
| `suspects` | `uri`s with two or more non-retired versions: the ones reconciled |
| `converged`, `wouldConverge`, `unchanged` | `converged`: `uri`s this run retired down to the winner. `wouldConverge`: `uri`s a dry run would retire down to the winner, nothing written (status `would-converge` in `results`; GitHub issue #279). A dry run has `converged: 0` and a normal run `wouldConverge: 0`. `unchanged`: `uri`s with nothing to retire |
| `skipped` | `uri`s not acted on, with a `reason`: `read-capped` (the read returned as many points as the read limit, 10000, so it may hide chunks of the winner), `winner-partly-retired` (a rollback is in flight or stopped half way: run the rollback again), `changed-concurrently` (a rollback, another cutover or a delete changed the `uri` while it was being reconciled, or the plugin refused a write for that reason; the next run decides) or `unguarded-plugin` (the plugin is older than the server and cannot guard the write or does not have `vector_update_payload`: nothing more was written; deploy the plugin) |
| `failed` | `uri`s whose read or retire failed, with a `reason`: `chunks-not-retired` (the next run retries them), `no-active-version` (every chunk of the `uri` is retired after the run: a rollback restores a version) or the text of an unexpected error |
| `chunksRetired`, `chunksWouldRetire` | `chunksRetired`: chunks this run flipped to retired. `chunksWouldRetire`: chunks a dry run would retire, the sum of `chunksToRetire` over its `would-converge` entries, nothing written (GitHub issue #297). A dry run has `chunksRetired: 0` and a normal run `chunksWouldRetire: 0` |
| `dryRun`, `results` | Whether it was a dry run, and one entry for each `uri` that was acted on, left on purpose or failed |

The worker exits 1 when the scan fails or any `uri` is `failed`, so such a Job
shows as Failed and Kubernetes retries it once. A skipped `uri` or a truncated
scan exits 0 with a warning, because running it again cannot change them.

**Limits.**
- **The scan always ends.** It stops early, reports `scanTruncated` and logs a
  warning with a `reason` when: the plugin answers without a `nextOffset`
  (`paging-unsupported`: an `agentic-tools` plugin older than the server ignores
  `offset`; the first page is then used exactly as the single page of earlier
  versions was, and is truncated only when it holds 10000 chunks, and a later
  page like that is not used), a continuation holds chunks of the page before it
  (`page-repeated`: not used), a page holds no chunk but names a next page
  (`page-empty`: Qdrant never answers that, so its continuation is not
  followed), the plugin returns a continuation the scan already followed
  (`cursor-repeated`), or 100 pages were read and more remain
  (`page-limit`, 1,000,000 non-retired chunks). Everything read before the stop
  is still reconciled, from a fresh read of each `uri`. It holds one page of
  chunks at a time, plus one entry per distinct `uri`.
- **The 10000-point read of one `uri`** is the same one the ingest makes. A
  `uri` whose chunks of every version reach it is skipped, never acted on. The
  ingest, `listVersions` and rollback refuse such a `uri` with
  `KNOWLEDGE_URI_READ_CAPPED`: see Growth of a uri and the per-uri read limit
  below.
- **Ordered against a rollback by one plugin process.** The re-check and the
  write are one step against other lifecycle writes of the `uri` through the
  plugin's write guard (GitHub issue #263), which holds inside one plugin
  process: see the limits in Lifecycle operations beside each other above.
- **The grace period is an assumption.** A live writer whose newest chunk is
  older than `graceSeconds` looks dead, and a complete higher version would then
  supersede it, which is what its own cutover does; keep it longer than the
  longest ingest.
- **Delay.** A stuck cutover is converged within about one `schedule` period; a
  dead writer's partial version within about `graceSeconds` plus one period.
- **Deploy order.** The reconciler calls only `vector_query` (with `offset` for
  the scan, with `guard` for the re-check of a `uri`) and `vector_update_payload`
  (with `guard`). Deploy the plugin first, as
  for the concurrent-ingest guard. Either order is safe: a server older than the
  plugin never sends `offset` or `guard` and gets the answers it always got, and
  a server newer than the plugin reads one page as before, reports
  `scanTruncated` when it is full, says why, and skips each `uri` it would write
  as `unguarded-plugin`.
- **Retention is not part of it.** Retired versions are still never deleted. The
  reconciler stays retire-only; deletion is deferred to a separate worker: see
  Growth of a uri and the per-uri read limit below.

---

## Growth of a uri and the per-uri read limit (GitHub issue #264)

Nothing deletes a retired version, so a `uri` holds every version it was ever
written at. Unchanged ingests no longer add versions (Step 2b), so a `uri` grows
only when its content changes. Three things bound what that growth can break.

**Every per-uri read is capped at `URI_QUERY_LIMIT` (10000 points).** Qdrant
returns points in point-id order, and point ids are hashes. A read that hits the
limit is therefore an arbitrary part of the `uri`'s versions, not the oldest or
the newest. `queryChunksByUri` and `queryChunksByUriGuarded` throw
`KnowledgeUriReadCappedError` for such a read, so no operation acts on part of a
`uri` by accident:

| Operation | At the limit |
|---|---|
| Ingest | Fails with code `KNOWLEDGE_URI_READ_CAPPED`, `uri` and `readLimit`. Nothing is chunked, embedded or stored. |
| Ingest, re-read before the cutover | Falls back to the read the ingest started from, as for any failed re-read, with a warning that carries the reason. |
| `listVersions` | Fails with the same code. It never lists part of the versions. |
| Rollback | Fails with the same code. It says nothing was written, or, when an earlier attempt of the same rollback had already flipped chunks before a re-read reached the limit, that it may be partly applied. |
| `deleteByUri`, and git sync's delete of a file gone upstream (`deleteChunksByUri`) | Completes: it deletes what each read returned and reads again while a read came back full. A point it already deleted that is read again stops it with an error. |
| Cutover reconciler | Unchanged: it skips the `uri` as `read-capped`. |

Through REST, a failed ingest answers 500 `INGEST_ERROR`, with the error's `code`
in `details`. In `job` ingestion mode the worker exits 1 on this failure, so the
Job is retried once and the caller gets a generic failure. The ingest still
refuses either way.

The way out for a `uri` at the limit is to delete it, which removes every
version, and ingest it again.

**A growth warning.** An ingest of a `uri` that holds more than
`URI_POINTS_WARN_THRESHOLD` (half the read limit, 5000 points) logs one warning
on its first read, then goes on:

```text
The uri holds many stored points: its retired versions are never removed (GitHub issue #264)
```

The warning carries `uri`, `points`, `versions`, `warnAbovePoints` and
`readLimit`. The threshold counts points, not versions, because both the limit
and the storage are counted in points. At half the limit, a `uri` growing at the
rate it has so far has as long again before its reads fail.

**Deletion is deferred.** When this warning fires in a real deployment, that is
the trigger to build deletion. The recorded default policy for then:

- A separate GC worker deletes a `uri`'s retired versions except the active
  version, the one before it, and the last 10 retired versions.
- It never deletes an incomplete version newer than the active one, because that
  may be an ingest still writing.
- The reconciler stays retire-only.

See `openspec/changes/archive/2026-12-08-skip-unchanged-kb-ingest-and-fail-at-cap/design.md`
(D3 to D5).

---

## Data Model

### Chunk Storage
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "vector": [0.15, -0.23, 0.89, ..., 0.42],  // Embedding
  "payload": {
    "content": "Kubernetes is a container orchestration...",
    "uri": "https://github.com/kubernetes/website/docs/...",
    "metadata": {
      "source": "github",
      "project": "kubernetes",
      "version": "1.28"
    },
    "chunkIndex": 2,
    "totalChunks": 5,
    "checksum": "sha256:abc123...",
    "ingestedAt": "2026-06-23T10:30:45.123Z",
    "extractedPolicyIds": [],
    "embeddingModel": "openai/text-embedding-3-small/1536",
    "version": 2,
    "lifecycleState": "active",
    "supersedesVersion": 1
  }
}
```
`embeddingModel` records the embedding service's `<provider>/<model>/<dimensions>`
that made the vector, so an ingest after a model switch is a change (GitHub issue
#264, Step 2b).
`version`/`lifecycleState`/`supersedesVersion` are top-level fields describing
*this chunk's own* place in the document's version history (PRD #108
Milestone 6) — unrelated to any `version` key a caller puts inside
`metadata` (e.g. a Kubernetes doc release like `"1.28"` above). A point's
`id` also incorporates its `version` (`uuidv5(`${uri}#v${version}#${chunkIndex}`,
...)`), so different versions of the same uri/chunkIndex are different,
independently-addressable Qdrant points, never overwriting each other.
`supersedesVersion` is absent (not `null`) on a document's first ingestion.

### Document Versioning (not deduplication)
```
URI is the document identity, not a dedup key:
https://github.com/org/repo/docs/guide.md → re-ingesting CHANGED content writes a NEW version
                                           │  (identical content writes nothing, Step 2b)
                                           └─ the previous version is retired
                                              (lifecycleState: "retired"),
                                              never deleted -- see Document
                                              Lifecycle Versioning and
                                              Rollback above.
```

---

## Configuration Sources

### 1. **Runtime Configuration**
```bash
# Control ingestion behavior via environment variables
export KNOWLEDGE_INGESTION_MODE=direct  # or 'job' (the Helm chart sets 'job'; job mode takes at most 131,043 bytes of content)
export KNOWLEDGE_COLLECTION=knowledge-base
export OPENAI_API_KEY=sk-...           # For embeddings
export QDRANT_URL=http://localhost:6333 # Vector DB
```

### 2. **Kubernetes ConfigMap** (Batch Documents)
```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: knowledge-ingestion-config
data:
  documents.json: |
    [
      {
        "uri": "https://example.com/doc1.md",
        "path": "/tmp/doc1.md"
      },
      {
        "uri": "https://example.com/doc2.md",
        "path": "/tmp/doc2.md"
      }
    ]
```

### 3. **Git Sync CronJob** (Git-based, Helm-configured)
```yaml
# charts/values.yaml
knowledgeSync:
  enabled: true
  sources:
    - name: my-docs
      repository:
        url: "https://github.com/org/docs"
        branch: main
      basePath: "docs"           # every *.md file under this path, recursively
      schedule: "0 */6 * * *"    # every 6 hours
```

---

## `/knowledge` Endpoint Capabilities

| Operation | Endpoint | Source | Notes |
|-----------|----------|--------|-------|
| **Add** | `POST /knowledge` | REST API | Real-time, immediate |
| **Query** | `GET /knowledge?q=...` | ALL sources | Searches all ingested docs |
| **Delete All** | `DELETE /knowledge` | REST API | Clears entire KB |
| **Delete by URI** | `DELETE /knowledge/source/:id` | Controller | Cleanup by source identifier |
| **List Docs** | `GET /knowledge/documents` | REST API | See all ingested documents |
| **Ask Question** | `POST /api/v1/nlp/queries` | REST API | AI-synthesized answer |
| **List Versions** | `GET /knowledge/versions?uri=...` | REST API | Document's version history (Milestone 6) |
| **Rollback** | `POST /knowledge/rollback` | REST API | Restore a prior version as active, no re-supply (Milestone 6) |

---

## Complete Ingestion Example

### Scenario: Ingest Kubernetes Documentation

```bash
# Step 1: Fetch documentation from GitHub
REPO="https://github.com/kubernetes/website"
curl -s "$REPO/raw/main/content/en/docs/concepts/workloads/pods/index.md" > /tmp/pods.md

# Step 2: Ingest via REST API
curl -X POST http://localhost:3456/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d @- <<EOF
{
  "content": "$(cat /tmp/pods.md)",
  "uri": "https://kubernetes.io/docs/concepts/workloads/pods/",
  "metadata": {
    "source": "kubernetes.io",
    "version": "1.28",
    "category": "concepts"
  }
}
EOF

# Response:
# {
#   "success": true,
#   "data": {
#     "uri": "https://kubernetes.io/docs/concepts/workloads/pods/",
#     "chunksCreated": 8,
#     "contentLength": 4523,
#     "message": "Document ingested successfully"
#   }
# }

# Step 3: Search the knowledge base
curl "http://localhost:3456/api/v1/knowledge?q=pod+lifecycle&limit=5"

# Response:
# {
#   "success": true,
#   "data": {
#     "chunks": [
#       {
#         "id": "550e8400-e29b-41d4-a716-446655440000",
#         "content": "Pod lifecycle...",
#         "uri": "https://kubernetes.io/docs/concepts/workloads/pods/",
#         "score": 0.92,
#         "chunkIndex": 3,
#         "totalChunks": 8,
#         "metadata": {...}
#       },
#       ...
#     ],
#     "totalMatches": 2,
#     "limit": 5
#   }
# }
```

---

## Key Insights

1. **Unified Storage**: All documents end up in same Qdrant collection
2. **Uniform Query**: Search works regardless of ingestion source
3. **Deduplication**: Same URI prevents duplicates across sources
4. **Two ways to run an ingest**: in the server process (`direct`) or in one Kubernetes Job per ingest (`job`, with a 131,043-byte limit on content); either way the request waits for the result
5. **AI-Powered**: Embeddings enable semantic search, not just keywords

---

## Performance Characteristics

| Operation | Time | Notes |
|-----------|------|-------|
| Ingest 1KB doc | ~200ms | Chunking + embedding + storage |
| Search KB | ~50ms | Vector similarity search |
| Delete all | ~100ms | Collection reset |
| Re-ingest same URI | ~200ms | Auto-deduplication first |

---

## Troubleshooting

### Documents not appearing in search
```bash
# Check if embedding service is running
curl http://localhost:3456/api/v1/knowledge/documents

# Verify document was ingested
# chunksCreated should be > 0
```

### Search returning irrelevant results
```bash
# Try different query
# Or increase limit to see more results
curl "http://localhost:3456/api/v1/knowledge?q=query&limit=20"

# Remember: Semantic search finds similar meaning, not exact matches
```

### Out of memory / performance issues
```bash
# Delete old documents
curl -X DELETE http://localhost:3456/api/v1/knowledge/source/old-uri

# Reduce chunk size (in plugin config)
# Reduce embedding model dimensions
```

---

## Architecture Summary

```
┌──────────────────────────────────────────────────────────┐
│              /api/v1/knowledge REST Endpoint              │
├──────────────────────────────────────────────────────────┤
│  POST /knowledge     → Ingest documents                  │
│  GET /knowledge      → Search all documents              │
│  DELETE /knowledge   → Clear entire KB                   │
└──────────────────────┬───────────────────────────────────┘
                       │
        ┌──────────────▼──────────────┐
        │  Knowledge Ingestion Core    │
        │  • Chunking                  │
        │  • Embedding generation      │
        │  • Vector storage            │
        └──────────────┬───────────────┘
                       │
        ┌──────────────▼──────────────┐
        │  Qdrant Vector Database      │
        │  • 100% searchable content   │
        │  • All ingestion sources     │
        │  • Semantic + keyword search │
        └──────────────────────────────┘
```

**All documents are unified, searchable, and accessible via the `/knowledge` endpoint.**
