# Knowledge Base API - Quick Reference

## The `/knowledge` Endpoint Works With ALL Ingested Documents

```
┌─────────────────────────────────────────────────────────────────┐
│  INGESTION SOURCES (multiple ways to add documents)             │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  1. REST API                          2. K8s Batch Job         │
│     POST /api/v1/knowledge               - Ingest many docs    │
│     ↓                                    ↓                     │
│  3. Git Sync CronJob                  4. MCP Tool              │
│     - Auto-sync from GitHub              - AI assistants      │
│     ↓                                    ↓                     │
│                                                                 │
│                  ┌─────────────────────────┐                    │
│                  │  UNIFIED KNOWLEDGE BASE  │                    │
│                  │  (Qdrant Vector DB)      │                    │
│                  │                          │                    │
│                  │  • All docs stored       │                    │
│                  │  • All searchable        │                    │
│                  │  • Deduplicated by URI   │                    │
│                  │                          │                    │
│                  │  /api/v1/knowledge       │                    │
│                  │  ├─ POST (ingest)        │                    │
│                  │  ├─ GET (search)         │                    │
│                  │  └─ DELETE (clear)       │                    │
│                  └─────────────────────────┘                    │
│                                                                 │
└─────────────────────────────────────────────────────────────────┘
```

---

## Three Ways to Use `/knowledge`

### 1️⃣ **Ingest Documents** (Add/Update)
```bash
# REST API - Real-time ingestion
curl -X POST http://localhost:3456/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d '{
    "content": "Kubernetes is a container orchestration platform...",
    "uri": "https://github.com/kubernetes/website/docs/guide.md",
    "metadata": {"source": "github", "version": "1.28"}
  }'

# OR K8s Batch Job (async, batch)
# Process 100+ documents without blocking

# OR Git Sync CronJob (auto-sync from GitHub, Helm-configured)
# charts/values.yaml:
#   knowledgeSync:
#     enabled: true
#     sources:
#       - name: my-docs
#         repository:
#           url: "https://github.com/org/docs"
#           branch: main
#         basePath: "docs"          # every *.md file, recursively
#         schedule: "0 0 * * *"     # daily
```

### 2️⃣ **Search All Documents** (Query)
```bash
# Searches ALL documents regardless of ingestion source
curl "http://localhost:3456/api/v1/knowledge?q=kubernetes+pod"

# Returns:
# - Docs from REST API uploads
# - Docs from K8s batch jobs
# - Docs from Git sync
# - Docs from MCP tool ingestion
# ALL in one unified search!
```

**Features:**
- ✅ Semantic search (understands meaning)
- ✅ Keyword fallback (exact matches)
- ✅ Configurable limit (default: 20)
- ✅ Filter by document URI
- ✅ Relevance scores (0-1)

### 3️⃣ **Delete Documents** (Remove)
```bash
# Delete ALL documents
curl -X DELETE http://localhost:3456/api/v1/knowledge

# OR Delete one document by URI
curl -X DELETE http://localhost:3456/api/v1/knowledge/source/https%3A%2F%2Fexample.com%2Fdoc.md
```

---

## Under the Hood: The Ingestion Pipeline

Every document goes through the same process:

```
Document Input
    │
    ├─ REST API POST /knowledge
    ├─ K8s Batch Job
    ├─ Git Sync CronJob
    └─ MCP Tool
    │
    ▼
┌─────────────────────────────────────┐
│  Delete Old Chunks (Deduplication)  │  ← If URI already exists
│  by URI - ensures no duplicates     │
└────────────────┬────────────────────┘
                 │
                 ▼
         ┌───────────────────┐
         │  Chunk Document   │  ← Break into semantic chunks
         │  (agentic-tools)  │     (paragraphs, sections)
         └────────┬──────────┘
                  │
                  ▼
        ┌─────────────────────┐
        │ Generate Embeddings │  ← Convert text to vectors
        │ (OpenAI API)        │     for semantic search
        └────────┬────────────┘
                 │
                 ▼
       ┌──────────────────────┐
       │ Store in Vector DB   │  ← Qdrant "knowledge-base"
       │ (Qdrant)             │     collection
       └──────────────────────┘
```

---

## Real-World Example: Complete Workflow

### Scenario: Build Kubernetes Documentation KB

```bash
# STEP 1: Clone documentation
git clone https://github.com/kubernetes/website /tmp/k8s-docs

# STEP 2: Ingest via REST API (one document)
curl -X POST http://localhost:3456/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d '{
    "content": "'"$(cat /tmp/k8s-docs/content/en/docs/concepts/workloads/pods/index.md)"'",
    "uri": "https://kubernetes.io/docs/concepts/workloads/pods/",
    "metadata": {
      "source": "kubernetes.io",
      "version": "1.28",
      "category": "concepts"
    }
  }'
# Response: chunksCreated: 8

# STEP 3: OR Ingest batch via K8s Job (multiple documents)
kubectl create -f knowledge-ingest-job.yaml
# Ingests 100+ markdown files in parallel

# STEP 4: OR Auto-sync from GitHub (continuous)
kubectl apply -f git-knowledge-source.yaml
# Updates daily from kubernetes/website repo

# STEP 5: Search unified KB
curl "http://localhost:3456/api/v1/knowledge?q=pod+lifecycle&limit=5"

# RESULT: Returns top 5 relevant chunks from ALL sources:
# - REST API uploaded docs
# - K8s batch ingested docs  
# - Git-synced docs
# ALL searchable with semantic understanding!
```

---

## Key Concepts

### 🔑 Deduplication by URI
```
URI = https://github.com/kubernetes/website/docs/pods.md

First ingest:  Creates 8 chunks
Re-ingest:     Deletes old 8 chunks, then creates new 8 chunks
                (never duplicates!)
```

### 🔑 Which documents hold catalogue rows
Specification catalogue rows (`| Query Patterns | ispec-... | specKey | IRI | version |`)
are read only from a document whose name, the last `/`-separated part of its URI, is
exactly `spec-identity-catalogue.md` (case included, under any directory; a query string
or fragment on the URI is part of the name). A row in any other document is ignored: it
resolves no specification and does not count in the catalogue checks. A git-synced file
keeps its file name in its URI, so name the file that way. To move rows from another
document, ingest them under a URI that ends `/<domain>/spec-identity-catalogue.md`.

This is not access control. Anyone who can write to the knowledge base can write a
document of that name.

### 🔑 Semantic vs. Keyword Search
```
Query: "How do I run containers?"

Semantic Match: Finds "Pod is the smallest unit..."
(understands the meaning, not exact keywords)

Keyword Match: Finds "container" in exact text
(traditional search)

Result: Both combined = better search!
```

### 🔑 All Sources Are Equal
```
These are equivalent:

A) POST /api/v1/knowledge + manual upload
B) K8s Job with 100 documents
C) Git Sync CronJob auto-syncing
D) MCP Tool ingest from Claude

Result in same KB ➜ Same search results!
```

---

## Response Format (Consistent Across All Operations)

```json
{
  "success": true,
  "data": {
    // Operation-specific data
    "chunks": [...],        // For search
    "chunksCreated": 5,     // For ingest
    "chunksDeleted": 42     // For delete
  },
  "meta": {
    "timestamp": "2026-06-23T10:30:45.123Z",
    "requestId": "rest_1719141045123_e2ab3442-e3ab-41c9-8c2a-227867d6fab7",
    "version": "v1"
  }
}
```

---

## API Endpoints Summary

| Endpoint | Method | Purpose | Source |
|----------|--------|---------|--------|
| `/api/v1/knowledge` | POST | Add/update documents | REST API |
| `/api/v1/knowledge` | GET | Search all documents | Any source |
| `/api/v1/knowledge` | DELETE | Clear entire KB (or `?uri=` for one document) | REST API |
| `/api/v1/knowledge/documents` | GET | List all documents | Any source |
| `/api/v1/nlp/queries` | POST | AI-synthesized answer | Any source |
| `/api/v1/knowledge/source/:id` | DELETE | Delete by source identifier | Controller |
| `/api/v1/knowledge/source/:id/reingest` | POST | Re-ingest a source (delete + re-sync job) | Controller |

### Input Limits

Lengths are characters (JavaScript string length), not bytes, except the Job-mode byte limit of an ingest's `content`, which counts UTF-8 bytes. The REST route and the MCP tool apply the same limit and the same error code.

| Input | REST | MCP | Limit | Error |
|-------|------|-----|-------|-------|
| Ingest `content` | `POST /api/v1/knowledge` | `manageKnowledge` `ingest` | 50 after trimming to 10,485,760 characters (`knowledge.validation.minContentLength` / `maxContentLength`) | `INVALID_CONTENT` (400 over REST) |
| Ingest `content`, Job mode only | `POST /api/v1/knowledge` | `manageKnowledge` `ingest` | 131,043 UTF-8 bytes, each `$` counted twice; no U+0000 in `content` or `uri` | `INVALID_CONTENT` (400 over REST) |
| Ingests at once, Job mode only | `POST` and `PUT /api/v1/knowledge` | `manageKnowledge` `ingest` | 4 for each server pod (`knowledge.ingestionJob.maxConcurrent`); the next one is refused before any Job is created | `INGEST_BUSY` (503 over REST, with `Retry-After`) |
| Search query | `GET /api/v1/knowledge?q=` (or `query=`) | `manageKnowledge` `search` | 2,000 | `QUERY_TOO_LONG` (400 over REST) |
| Question | `POST /api/v1/nlp/queries` `query` | `askQueries` `query` | 2,000 | `QUERY_TOO_LONG` (400 over REST) |

- **Job-mode byte limit (issue #617):** in Job mode (`KNOWLEDGE_INGESTION_MODE=job`, which the Helm chart sets; the server's own default without it is `direct`) an ingest accepts at most 131,043 bytes of content, counted in UTF-8 bytes: a character takes one to four bytes, so 43,681 euro signs (`€`) are exactly 131,043 bytes, and each `$` counts as two because the Job writes it as `$$` to keep it as sent. Content or a `uri` holding U+0000 is refused too. A larger document that passed the request's own validation and the character bounds is refused with `INVALID_CONTENT` before any Job is submitted, and the message names the limit in bytes. The Job carries the document in one environment value, and the Linux kernel takes at most 131,072 bytes for one environment string in all (name, `=`, value and the terminating NUL). The metadata's JSON text (131,042 bytes), the `uri` (131,047 bytes) and the size of the Job as a whole (the cluster's 262,144-byte limit on a Job's annotations, which `<`, `>` and `&` reach sooner because each takes six bytes there) are refused the same way. Direct mode and the knowledge-base git sync are not limited by it. **Known limitation:** Job mode cannot ingest a document over 131,043 bytes. The order of the checks, the numbers in the error and an example: [Job mode: a byte limit](knowledge-restful-api.md#job-mode-a-byte-limit).
- **Ingests at once (issue #621):** in Job mode one server pod waits on at most `knowledge.ingestionJob.maxConcurrent` ingest Jobs (4 by default). An ingest over it gets 503 `INGEST_BUSY` and a `Retry-After` header, stores nothing and can be sent again; a client that loads documents in bulk retries or sends fewer at once, or the operator raises the value. The answer and what is counted: [Job mode: concurrent ingests](knowledge-restful-api.md#job-mode-concurrent-ingests).
- **MCP ingest (issue #345):** the content rule is new on MCP. Content under 50 characters after trimming, which the MCP ingest accepted before, is now refused there too.
- **Unchanged by #345:** the git-sync and ingestion-job workers, which do not go through the tool. The query limit applies to caller input only, not to the searches the service runs itself (such as `askQueries`' own sub-queries).

Error bodies: [RESTful Knowledge Base API](knowledge-restful-api.md#content-length).

---

## Configuration

### Environment Variables
```bash
# Embedding service (required for search)
export OPENAI_API_KEY=sk-...

# Vector database
export QDRANT_URL=http://localhost:6333

# Ingestion mode
export KNOWLEDGE_INGESTION_MODE=direct    # or 'job'

# AI provider (for /ask endpoint)
export AI_PROVIDER=deepseek
export AI_PROVIDER_KEY=sk-...
```

### Kubernetes ConfigMap (Batch Documents)
```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: knowledge-batch-config
data:
  documents.json: |
    [
      {"uri": "https://...", "path": "/data/doc1.md"},
      {"uri": "https://...", "path": "/data/doc2.md"}
    ]
```

### Git Sync CronJob (Auto-Sync, Helm-configured)
```yaml
# charts/values.yaml
knowledgeSync:
  enabled: true
  sources:
    - name: org-docs                      # used as metadata.sourceIdentifier
      repository:
        url: "https://github.com/org/documentation"
        branch: main
        secretRef: {name: nlp-ms-secrets, key: git-token}  # optional; omit for public repos
      basePath: "docs"                    # every *.md file under this path, recursively
      schedule: "0 */6 * * *"             # standard crontab syntax
```
Rendered by `charts/templates/kb-sync-cronjob.yaml` into a recurring
`CronJob` plus a post-install/post-upgrade hook `Job` — no CRD or
controller involved.

---

## Performance Notes

| Operation | Latency | Notes |
|-----------|---------|-------|
| Ingest 1KB | ~200ms | Chunking + embedding + storage |
| Search KB | ~50ms | Vector similarity search |
| Ingest 1MB | ~2s | Large document processing |
| Delete all | ~100ms | Collection reset |
| 10 parallel searches | ~100ms | Concurrent queries |

---

## Common Questions

**Q: Does `/knowledge` only work with documents ingested via REST API?**
A: No! It searches ALL documents regardless of source:
- REST API POST uploads
- K8s batch jobs
- Git Sync CronJob synced docs
- MCP tool ingestions

**Q: Can I mix different ingestion sources?**
A: Yes! The knowledge base is unified. You can:
- Upload via REST API
- Auto-sync from GitHub
- Batch ingest via K8s
- All documents searchable together

**Q: What happens if I ingest the same document twice?**
A: Automatic deduplication! The system:
1. Detects same URI
2. Deletes old chunks first
3. Stores new chunks
Result: No duplicates, always latest version

**Q: Can I search across multiple languages?**
A: Yes! Embeddings work for 95+ languages.
OpenAI embeddings are multilingual.

**Q: Is search real-time?**
A: Yes! ~50ms search latency regardless of KB size.
Qdrant uses HNSW indexing for fast similarity search.

---

## Architecture Diagram

```
┌────────────────────────────────────────────────────────────┐
│                   /api/v1/knowledge                        │
├────────────────────────────────────────────────────────────┤
│                                                            │
│  Handles all document operations:                         │
│  • POST   (ingest from any source)                       │
│  • GET    (search unified KB)                            │
│  • DELETE (clear entire KB)                              │
│                                                            │
│         ↓         ↓         ↓         ↓                   │
│      REST API  K8s Job  Git Sync  MCP Tool               │
│                                                            │
│              ↓ (all sources) ↓                            │
│                                                            │
│    ┌─────────────────────────────────┐                    │
│    │  Knowledge Ingestion Pipeline    │                    │
│    │  1. Chunking                     │                    │
│    │  2. Embeddings                   │                    │
│    │  3. Deduplication by URI         │                    │
│    │  4. Vector Storage               │                    │
│    └──────────┬──────────────────────┘                    │
│               │                                            │
│    ┌──────────▼──────────────────┐                        │
│    │  Qdrant Vector Database      │                        │
│    │  "knowledge-base" collection │                        │
│    │  • 100% searchable           │                        │
│    │  • Semantic + keyword        │                        │
│    │  • Deduplicated              │                        │
│    └──────────────────────────────┘                        │
│                                                            │
└────────────────────────────────────────────────────────────┘

Result: ONE unified knowledge base, MULTIPLE ingestion sources!
```

---

## Next Steps

1. **Read**: `docs/knowledge-restful-api.md` for endpoint details
2. **Read**: `docs/knowledge-ingestion-architecture.md` for deep dive
3. **Test**: Use curl examples above
4. **Deploy**: Configure K8s jobs or the `knowledgeSync` Helm values (Git Sync CronJob)
5. **Search**: Query unified KB with `/api/v1/knowledge?q=...`

✅ All documents are unified, searchable, and accessible!
