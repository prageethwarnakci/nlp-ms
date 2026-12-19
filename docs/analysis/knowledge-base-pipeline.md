# Knowledge Base: Ingestion, Search, and Git Sync

Codebase-analysis task 13. Covers `manageKnowledge`/`askQueries`, the
ingestion pipeline (single-document and Git-based), vector storage, and
synchronization. Verified against source on 2026-07-14.

## Everything routes through the plugin — no direct Qdrant client in `src/`

`manage-knowledge.ts`'s four operations (`ingest`, `search`, `deleteByUri`,
`deleteAll`) and `knowledge-ask.ts` never talk to Qdrant directly. Every
vector/chunk operation goes through `invokePluginTool('agentic-tools', ...)`
(`src/core/plugin-registry.ts`) — `knowledge_chunk`, `vector_store`,
`vector_search`, `vector_query`, `vector_list`, `vector_delete`,
`vector_delete_all`, `collection_initialize`, `collection_stats`. The actual
Qdrant client and chunking algorithm live in `packages/agentic-tools/`, a
separate process/container (see task 16 for the plugin boundary). This
means: `src/`'s knowledge code owns orchestration (validation, embedding
generation, response shaping), not storage. Collection name is a single
constant, `KNOWLEDGE_COLLECTION = 'knowledge-base'`, duplicated identically
in three files (`manage-knowledge.ts`, `knowledge-ingestion.ts`,
`knowledge-ingestion-job.ts`) rather than a shared constant — minor, but a
rename would require touching all three.

## Ingest pipeline: direct vs. job mode

`manageKnowledge` `ingest` branches on `KNOWLEDGE_INGESTION_MODE` (env var,
default `'direct'`):

- **Direct mode** (default): `ingestKnowledgeDocument()` runs inline in the
  MCP server process — delete existing chunks for the URI (re-ingestion is
  upsert-by-URI, not additive), call `knowledge_chunk` on the plugin,
  `collection_initialize` (idempotent — creates the Qdrant collection +
  text index if missing, sized to the embedding provider's dimensions),
  then loop chunks calling `EmbeddingService.generateEmbedding()` +
  `vector_store` one chunk at a time (not batched — `embedMany` exists on
  `EmbeddingProvider` but ingestion doesn't use it).
- **Job mode** (`KNOWLEDGE_INGESTION_MODE=job`): `runKnowledgeIngestionJob()`
  (`knowledge-ingestion-job.ts`) creates a real Kubernetes `Job` in-cluster
  running `dist/jobs/knowledge-ingest-worker.js` (via the plugin's
  presumably `kubectl`-backed job-management tool), waits for completion,
  and returns its result. This exists so a large/slow ingestion doesn't tie
  up the shared MCP server process's event loop or its single
  `EmbeddingService` circuit breaker for the duration. `KNOWLEDGE_INGESTION_PLUGIN_URL`
  must be set for this mode (the worker pod needs its own plugin connection
  — it doesn't inherit the MCP server's).

Both modes funnel through the exact same `ingestKnowledgeDocument()` function
in `src/core/knowledge-ingestion.ts` — job mode doesn't duplicate ingest
logic, only wraps it in Job scheduling.

## Duplicated search/delete implementations — one live, one dead

`manage-knowledge.ts` and `core/knowledge-ingestion.ts` each define their own
full implementation of `searchKnowledgeBase()` and chunk-deletion logic — not
delegating to one shared version, despite being near-identical (same plugin
calls, same "collection not found → empty result, not error" handling, same
result shape):

- **`manage-knowledge.ts`'s `searchKnowledgeBase()`** is the live one: both
  `resolveIntent` (via `kbSearchExecutor`, see
  `docs/analysis/intent-resolution-pipeline.md`) and `askQueries` import it
  from `./manage-knowledge`.
- **`core/knowledge-ingestion.ts`'s `searchKnowledgeBase()` and
  `deleteKnowledgeByUri()` are dead code** — grep across `src/` and `tests/`
  found zero call sites for either. Only that file's `ingestKnowledgeDocument()`
  and the internal `deleteChunksByUri()` helper are actually used, by the
  ingest-worker and git-sync-worker jobs. The two unused exports are a clean,
  verified deletion candidate (removing them wouldn't touch any live code
  path, direct or job-mode).

## GitHub sync is a Helm CronJob, not a `GitKnowledgeSource` CRD's controller

Worth stating precisely, since the vendored controller chart that shipped
the `GitKnowledgeSource` CRD (and its 4 sibling CRDs) was removed entirely
in PRD #55 (2026-07-21) — it's easy to assume from the CRD having existed
that a controller reconciled it. It never did, in any code this repo
shipped. `src/jobs/knowledge-git-sync-worker.ts`'s own header comment is
explicit:

> Runs inside a Kubernetes CronJob … and **replaces the external
> GitKnowledgeSource controller, which silently ingests every document with
> zero chunks despite reporting success**.

The real mechanism is `charts/templates/kb-sync-cronjob.yaml`, driven entirely
by Helm values (`knowledgeSync.sources[]`: `repository.url`, `branch`,
`basePath`, `schedule`, optional `repository.secretRef` for private repos) —
one `CronJob` (recurring, per configured schedule) **plus** one
`post-install`/`post-upgrade` hook `Job` (immediate first sync on
deploy/upgrade) per source, sharing one pod-spec template
(`nlp-ms.kbSyncPodSpec`) so the container definition isn't duplicated. The
worker (`runKnowledgeGitSync`):

1. Shallow-clones the repo (`cloneRepo`, depth 1) to a temp dir.
2. Recursively collects every `.md` file, builds a stable URI per file —
   `<repo>/blob/<branch>/<relative-path>` — **matching the format the old
   buggy CRD controller used**, specifically so re-syncing recognizes and
   upserts already-ingested documents instead of duplicating them under a
   different URI scheme.
3. Ingests each file via the same `ingestKnowledgeDocument()` used by direct
   MCP-tool ingestion.
4. Diffs current vs. previously-known URIs for that `sourceIdentifier`
   (`listKnowledgeBaseDocuments({sourceIdentifier})`) and deletes chunks for
   any file no longer present upstream — sync is authoritative/mirroring,
   not additive-only.

The `GitKnowledgeSource` CRD schema is still defined and installable (a user
could `kubectl apply` one), but nothing in this repo reconciles it — creating
one would have no effect. Whether the external controller it was designed
for is still deployed anywhere outside this repo wasn't determined here;
from this repo's perspective alone, the CRD is vestigial and the Helm-values
CronJob is the sole real sync path. Worth flagging for cleanup or at minimum
a doc note near the CRD template warning it's non-functional without an
external controller this repo doesn't ship.

## Deduplication and reingestion semantics

Both ingestion paths implement re-ingestion as **delete-then-recreate by
URI**, not incremental diffing at the chunk level: `ingestKnowledgeDocument()`
unconditionally calls `deleteChunksByUri(uri)` before chunking/storing, every
time, regardless of whether content actually changed. `tests/integration/tools/kb-deduplication.test.ts`
and `tests/integration/workflows/kb-gitknowledgesource-sync.test.ts` (the
latter, despite its name, simulates URI/content ingestion behavior directly
via the tool rather than exercising the CronJob worker or CRD) exercise this
against near-duplicate and identical content — the dedup logic being tested
is really "does re-ingesting the same URI correctly replace, not
accumulate," not fuzzy content-similarity matching.

## Embedding provider — independent of the chat/reasoning AI provider

`EmbeddingService` (`core/embedding-service.ts`) deliberately decouples
embedding configuration from `AI_PROVIDER`/`AI_MODEL` (used for chat/tool
reasoning): a deployment can run `AI_PROVIDER=deepseek` for intent
resolution while still using OpenAI embeddings, via a separate
`OPENAI_API_KEY` / `EMBEDDINGS_API_KEY`+`EMBEDDINGS_BASE_URL` pair. Supports
three providers via the Vercel AI SDK (`openai` default, `google`,
`amazon_bedrock` — `EMBEDDING_PROVIDERS` constant), though the file's own
header comment describes only "two configuration modes (OpenAI only)" —
a minor doc/code mismatch, since the class itself clearly branches on all
three providers. Default: OpenAI `text-embedding-3-small`, 1536 dimensions.
Backed by a shared module-level `CircuitBreaker` (3 consecutive failures
opens it, 30s cooldown) — so a failing embeddings endpoint degrades ingest
and search together for 30s at a time, across all callers, not per-request.
No key configured → `isAvailable()` returns false and both ingest and search
fail with an explicit "Embedding service not available" error, **not** the
"gracefully falls back to keyword-only search" behavior the file's own
header comment advertises. Tracing the claim further: there are
two embedding methods — `generateEmbedding()` (singular), the one
`manage-knowledge.ts`/`knowledge-ingestion.ts` actually call for both ingest
and search, throws immediately on unavailability/failure, "no silent
fallback" per its own inline comment; `generateEmbeddings()` (plural/batch)
does return `[]` on failure with a "falling back to keyword search" log
line, but (a) has zero callers anywhere in `src/` — confirmed by grep — and
(b) returning an empty array isn't keyword search, just an absence of
results. The keyword-fallback behavior described in the module doc-comment
was never implemented; both the doc-comment and the dead `generateEmbeddings()`
method are cleanup/correction candidates. (Status, 2026-12-04: the header was
corrected in GitHub issue #319 and the batch log line in #329; the batch
method still has no callers.)
