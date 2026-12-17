# Knowledge Base REST API Design

## HTTP Semantics & Idempotency

### The Key Principle

```
POST → NOT idempotent (creates new resource each time)
PUT  → IDEMPOTENT (replaces resource, same result each time)
```

### Knowledge Base Application

```
POST /api/v1/knowledge
├─ Intent: Create/ingest a new document
├─ Behavior: Chunks document, embeds, stores in KB
├─ Idempotent: NO (calling twice with different content = creates duplicates if not deduplicated)
├─ Use Case: First time ingesting a document
└─ Response: 200 OK with chunksCreated count

PUT /api/v1/knowledge
├─ Intent: Update/replace an existing document
├─ Behavior: Delete old chunks by URI → ingest new chunks
├─ Idempotent: YES (calling twice = same result, deduped by URI)
├─ Use Case: Re-ingesting updated version of document
└─ Response: 200 OK with chunksCreated count (for new version)
```

---

## REST API Operations

### Complete Knowledge Base API

```
┌─────────────────────────────────────────────────────┐
│          Knowledge Base REST API (PRD #356)         │
├─────────────────────────────────────────────────────┤
│                                                     │
│  POST   /api/v1/knowledge                          │
│  ├─ Create/ingest a new document                   │
│  ├─ Idempotent: NO                                 │
│  ├─ Request: { content, uri, metadata }            │
│  └─ Returns: chunksCreated count                   │
│                                                     │
│  PUT    /api/v1/knowledge  ← NEW (Recommended!)   │
│  ├─ Update existing document (idempotent)         │
│  ├─ Idempotent: YES ✅                            │
│  ├─ Request: { content, uri, metadata }            │
│  └─ Returns: chunksCreated count (for new version) │
│                                                     │
│  GET    /api/v1/knowledge?q=<query>               │
│  ├─ Search all documents                          │
│  ├─ Idempotent: YES                               │
│  ├─ Parameters: q, limit, uriFilter               │
│  └─ Returns: chunks with scores                   │
│                                                     │
│  GET    /api/v1/knowledge/documents               │
│  ├─ List all documents                            │
│  ├─ Idempotent: YES                               │
│  ├─ Parameters: sourceIdentifier, limit           │
│  └─ Returns: document metadata                    │
│                                                     │
│  POST   /api/v1/nlp/queries                       │
│  ├─ Ask question (AI-synthesized answer)          │
│  ├─ Idempotent: NO (AI-generated content varies)  │
│  ├─ Body: { query, limit, uriFilter }             │
│  ├─ Returns: answer + source chunks               │
│  └─ Also exposed as MCP tool `askQueries`       │
│                                                     │
│  DELETE /api/v1/knowledge                         │
│  ├─ Delete all documents                          │
│  ├─ Idempotent: YES (no-op if empty)              │
│  └─ Returns: chunksDeleted count                  │
│                                                     │
│  DELETE /api/v1/knowledge/source/:uri             │
│  ├─ Delete specific document                      │
│  ├─ Idempotent: YES (no-op if not found)          │
│  └─ Returns: chunksDeleted count                  │
│                                                     │
└─────────────────────────────────────────────────────┘
```

---

## When to Use POST vs PUT

### Use POST When:
- ✅ Creating a completely new document
- ✅ First time ingesting a document
- ✅ Uncertain if document already exists
- ✅ Client doesn't care about duplicates (relies on server dedup)

```bash
curl -X POST http://localhost:3456/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d '{
    "content": "New document content",
    "uri": "https://example.com/new-doc.md",
    "metadata": {"source": "github"}
  }'
```

### Use PUT When:
- ✅ Updating an existing document (RECOMMENDED)
- ✅ Re-ingesting with new/updated content
- ✅ Want to be explicit: "this is an update"
- ✅ Need idempotent operation (safe to retry)
- ✅ Client expects: same URI = replace, not duplicate

```bash
curl -X PUT http://localhost:3456/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d '{
    "content": "Updated document content (fixed typo)",
    "uri": "https://example.com/guide.md",
    "metadata": {"source": "github", "version": "1.1"}
  }'
```

---

## Idempotency Guarantee

### What Idempotent Means

```
Calling an operation 1x, 2x, or 100x = SAME RESULT
(No side effects from repeated calls)
```

### PUT is Idempotent

```bash
# First call
PUT /api/v1/knowledge
{ "uri": "https://...", "content": "Updated content v2" }
→ Response: { "success": true, "chunksCreated": 5 }

# Second call (same request)
PUT /api/v1/knowledge
{ "uri": "https://...", "content": "Updated content v2" }
→ Response: { "success": true, "chunksCreated": 5 }  ← SAME!

# Why: Server deletes old chunks first, then ingests new
# Same URI + same content = same result
```

### POST is NOT Idempotent (Without Dedup)

```bash
# First call
POST /api/v1/knowledge
{ "uri": "https://...", "content": "content" }
→ Response: { "success": true, "chunksCreated": 5 }

# Second call (same request)
POST /api/v1/knowledge
{ "uri": "https://...", "content": "content" }
→ Response: { "success": true, "chunksCreated": 5 }
→ But now KB has 10 chunks total! ⚠️

# Server DOES deduplicate by URI, so in practice:
# Same URI detected → old chunks deleted → new chunks stored
# Result: Same as PUT (idempotent via dedup)
```

---

## Practical Scenarios

### Scenario 1: Ingest New Document
```bash
# Use POST (first time)
curl -X POST http://localhost:3456/api/v1/knowledge \
  -d '{"content": "New doc", "uri": "https://..."}'
```

### Scenario 2: Update Existing Document
```bash
# Use PUT (more explicit, idempotent)
curl -X PUT http://localhost:3456/api/v1/knowledge \
  -d '{"content": "Updated doc", "uri": "https://..."}'
```

### Scenario 3: Retry on Network Failure
```bash
# Use PUT (safe to retry multiple times)
curl -X PUT http://localhost:3456/api/v1/knowledge \
  -d '{...}'
# Network error? Retry 3x, same result guaranteed!
```

### Scenario 4: Batch Update
```bash
# Use PUT (can call in any order, any number of times)
for doc in $documents; do
  curl -X PUT http://localhost:3456/api/v1/knowledge \
    -d "$doc"
done
# Safe to run multiple times, same result
```

---

## How They Work Under the Hood

### Both POST and PUT Use Same Handler

```typescript
// src/interfaces/rest-api.ts

'POST:/api/v1/knowledge': () => this.handleKnowledgeIngest(req, res, requestId, body),
'PUT:/api/v1/knowledge':  () => this.handleKnowledgeIngest(req, res, requestId, body),

// Same handler for both!
private async handleKnowledgeIngest(...) {
  // 1. Validate content and URI
  // 2. Delete existing chunks for this URI (deduplication)
  // 3. Chunk document
  // 4. Generate embeddings
  // 5. Store in Qdrant
  // 6. Return success
}
```

### The Deduplication Step Makes Both Idempotent

```
Input: { uri: "https://example.com/guide.md", content: "..." }

Step 1: Query KB for chunks with matching URI
  → Found: 8 old chunks for this URI

Step 2: Delete old chunks
  → Deleted 8 chunks

Step 3: Ingest new chunks from updated content
  → Created 8 new chunks

Result: Same URI = replaced, not duplicated
        Calling again = same result (idempotent)
```

---

## REST API Maturity

### Level 1: RPC-Style (Before)
```
POST /api/v1/tools/manageKnowledge
{ "operation": "ingest", "content": "...", "uri": "..." }

POST /api/v1/tools/manageKnowledge
{ "operation": "search", "query": "..." }

POST /api/v1/tools/manageKnowledge
{ "operation": "deleteAll" }

❌ All operations are POST (violates REST semantics)
❌ Unclear intent (operation field instead of HTTP verb)
```

### Level 2: RESTful (Current + PUT)
```
POST   /api/v1/knowledge            ← Create
PUT    /api/v1/knowledge            ← Update (NEW)
GET    /api/v1/knowledge?q=...      ← Read
DELETE /api/v1/knowledge            ← Delete all
DELETE /api/v1/knowledge/source/:id ← Delete one

✅ HTTP verbs match semantics
✅ Clear, idempotent operations
✅ Standard REST design
✅ Client-friendly
```

---

## Summary: POST vs PUT

| Aspect | POST | PUT |
|--------|------|-----|
| **Intent** | Create | Update/Replace |
| **Idempotent** | NO (via dedup) | YES |
| **Same URI twice** | Deduplicated (acts like PUT) | Always replaces |
| **Explicit intent** | Ambiguous | Clear: "update this" |
| **Recommended for** | First ingest | Re-ingest/update |
| **Handler** | Same | Same |
| **Behavior** | Delete old → ingest new | Delete old → ingest new |
| **Result** | chunksCreated | chunksCreated |

---

## Best Practices

```
✅ DO: Use PUT for updates (idempotent, clear intent)
✅ DO: Use POST if uncertain (will deduplicate anyway)
✅ DO: Both work identically (same handler)
✅ DO: Retry PUT requests safely
✅ DO: Use PUT in batch operations (safe to re-run)

❌ DON'T: Rely on POST being unique (it's deduplicated)
❌ DON'T: Assume POST is non-idempotent (dedup makes it so)
❌ DON'T: Use POST for "definitely update" (PUT is clearer)
```

---

## Client Library Recommendation

When building SDKs or clients:

```typescript
// Good SDK design
await kb.ingest(document)     // POST (first time)
await kb.update(document)     // PUT (updating)
await kb.search(query)        // GET
await kb.delete()             // DELETE all
await kb.deleteOne(uri)       // DELETE one

// Both ingest() and update() can accept same params
// Different method names clarify intent
// Both use same URI-based deduplication
```

---

**Key Takeaway:** PUT is idempotent and explicitly signals "update" intent. Use it for all document updates.**
