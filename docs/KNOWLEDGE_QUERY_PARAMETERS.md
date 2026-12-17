# Knowledge Base Query Parameters Guide

## Overview

The Knowledge Base API supports multiple query endpoints, each with different parameters to filter, search, and retrieve documents.

---

## 🔍 **Query Parameters by Endpoint**

### 1️⃣ **Search Documents** - `GET /api/v1/knowledge`

**Primary search endpoint for semantic/keyword search**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `q` | string | ✅ YES | - | Search query (question or keywords), at most 2,000 characters; `query` is an alias |
| `limit` | integer | ❌ no | 20 | Max chunks to return (1-1000) |
| `uriFilter` | string | ❌ no | - | Filter results to specific document URI |

**Examples:**

```bash
# Basic search
curl "http://localhost:3456/api/v1/knowledge?q=kubernetes"

# With limit (get more results)
curl "http://localhost:3456/api/v1/knowledge?q=pod&limit=50"

# Filter to specific document
curl "http://localhost:3456/api/v1/knowledge?q=pod&uriFilter=https%3A%2F%2Fgithub.com%2Fkubernetes%2Fwebsite%2Fdocs%2Fpods.md"

# Multiple parameters
curl "http://localhost:3456/api/v1/knowledge?q=deployment&limit=10&uriFilter=https%3A%2F%2Fexample.com%2Fdocs%2Fguide.md"
```

**Response includes:**
```json
{
  "success": true,
  "data": {
    "chunks": [
      {
        "id": "uuid",
        "content": "...",
        "uri": "...",
        "score": 0.95,
        "chunkIndex": 2,
        "totalChunks": 5,
        "metadata": {}
      }
    ],
    "totalMatches": 42,
    "limit": 20
  }
}
```

---

### 2️⃣ **List Documents** - `GET /api/v1/knowledge/documents`

**List all documents currently in knowledge base**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `sourceIdentifier` | string | ❌ no | - | Filter by source ID (from metadata) |
| `limit` | integer | ❌ no | 10000 | Max chunks to scan for deduplication |

**Examples:**

```bash
# List all documents
curl "http://localhost:3456/api/v1/knowledge/documents"

# Filter by source
curl "http://localhost:3456/api/v1/knowledge/documents?sourceIdentifier=github"

# Limit scan (faster for large KB)
curl "http://localhost:3456/api/v1/knowledge/documents?limit=1000"

# Combined
curl "http://localhost:3456/api/v1/knowledge/documents?sourceIdentifier=github&limit=5000"
```

**Response includes:**
```json
{
  "success": true,
  "data": {
    "documents": [
      {
        "uri": "https://github.com/kubernetes/website/docs/pods.md",
        "chunkCount": 8,
        "totalChunks": 8,
        "ingestedAt": "2026-06-23T10:30:45.123Z",
        "sourceIdentifier": "github",
        "metadata": {"version": "1.28"}
      }
    ],
    "totalDocuments": 42,
    "chunksScanned": 10000,
    "limit": 10000,
    "sourceIdentifier": "github"
  }
}
```

---

### 3️⃣ **Ask Question (AI)** - `POST /api/v1/nlp/queries`

**Get AI-synthesized answer from knowledge base**

**Body Parameters (JSON):**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `query` | string | ✅ YES | - | Natural language question, at most 2,000 characters |
| `limit` | integer | ❌ no | 20 | Max chunks to retrieve per search |
| `uriFilter` | string | ❌ no | - | Filter to specific document URI |

**Examples:**

```bash
# Basic question
curl -X POST http://localhost:3456/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -d '{"query": "How do I create a Kubernetes pod?"}'

# With limit (more context for AI)
curl -X POST http://localhost:3456/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -d '{
    "query": "What are the lifecycle phases?",
    "limit": 50
  }'

# Filter to specific document
curl -X POST http://localhost:3456/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -d '{
    "query": "How does pod scheduling work?",
    "uriFilter": "https://kubernetes.io/docs/concepts/workloads/pods/"
  }'
```

**Response includes:**
```json
{
  "success": true,
  "data": {
    "answer": "Based on the documentation, pods are created by...",
    "sources": [
      {
        "uri": "https://kubernetes.io/docs/concepts/workloads/pods/",
        "title": "Pod Concepts"
      }
    ],
    "chunks": [
      {
        "content": "...",
        "uri": "...",
        "score": 0.92,
        "chunkIndex": 1
      }
    ]
  }
}
```

---

### 4️⃣ **Delete by Source** - `DELETE /api/v1/knowledge/source/:sourceIdentifier`

**Delete all chunks for a specific document**

**Path Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sourceIdentifier` | string | ✅ YES | Document URI (URL-encoded) |

**Examples:**

```bash
# Delete specific document
curl -X DELETE "http://localhost:3456/api/v1/knowledge/source/https%3A%2F%2Fgithub.com%2Fkubernetes%2Fwebsite%2Fdocs%2Fpods.md"

# URL-encoded example
# Original: https://github.com/kubernetes/website/docs/pods.md
# Encoded:  https%3A%2F%2Fgithub.com%2Fkubernetes%2Fwebsite%2Fdocs%2Fpods.md
```

**Response includes:**
```json
{
  "success": true,
  "data": {
    "sourceIdentifier": "https://github.com/kubernetes/website/docs/pods.md",
    "chunksDeleted": 8
  }
}
```

---

### 5️⃣ **Trigger Re-ingestion** - `POST /api/v1/knowledge/source/:sourceIdentifier/reingest`

**Delete existing chunks for a source, then create a Kubernetes Job to re-ingest it (e.g., GitKnowledgeSource)**

**Path Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `sourceIdentifier` | string | ✅ YES | Source identifier (GitKnowledgeSource name or URI prefix); alphanumeric, hyphens, underscores only |

**Examples:**

```bash
curl -X POST http://localhost:3456/api/v1/knowledge/source/my-git-source/reingest \
  -H "Authorization: Bearer <token>"
```

**Response includes:**
```json
{
  "success": true,
  "data": {
    "sourceId": "my-git-source",
    "jobId": "kb-reingest-my-git-source-1720000000000",
    "message": "Ingestion job created. KB cleaned and re-ingestion started.",
    "deletedChunks": 8,
    "jobStatus": "pending"
  }
}
```

---

## 📊 **Parameter Comparison Table**

| Endpoint | Method | `q`/`query` | `limit` | `uriFilter`/`sourceIdentifier` | Path Params |
|----------|--------|-----------|--------|-------------------------------|------------|
| Search | GET | ✅ Required | ❌ Optional (20) | ❌ Optional | - |
| List Documents | GET | - | ❌ Optional (10000) | ❌ Optional | - |
| Ask Question | POST | ✅ Required | ❌ Optional (20) | ❌ Optional | - |
| Delete by Source | DELETE | - | - | - | ✅ Required |
| Delete All | DELETE | - | - | - | - |
| Reingest by Source | POST | - | - | - | ✅ Required |

**Query length (issue #345):** on Search and Ask Question, a `q`/`query` over 2,000 characters gets 400 `QUERY_TOO_LONG`, with `details: { "queryLength": 2001, "maxLength": 2000 }` for a 2,001-character query. Nothing is searched or sent to the AI. See [RESTful Knowledge Base API](knowledge-restful-api.md) for the full body.

---

## 🎯 **Common Query Scenarios**

### **Scenario 1: Find specific information**
```bash
curl "http://localhost:3456/api/v1/knowledge?q=pod+lifecycle&limit=5"
```
Returns top 5 most relevant chunks about pod lifecycle.

---

### **Scenario 2: Search within one document**
```bash
curl "http://localhost:3456/api/v1/knowledge?q=scheduling&uriFilter=https%3A%2F%2Fkubernetes.io%2Fdocs%2Fpods%2F"
```
Search only within that specific document.

---

### **Scenario 3: Get AI-synthesized answer**
```bash
curl -X POST http://localhost:3456/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -d '{
    "query": "What are the best practices for pod security?",
    "limit": 30
  }'
```
AI reads top 30 chunks and provides synthesized answer.

---

### **Scenario 4: List all documents from GitHub**
```bash
curl "http://localhost:3456/api/v1/knowledge/documents?sourceIdentifier=github"
```
See all documents ingested from GitHub source.

---

### **Scenario 5: Find and filter documents**
```bash
# First list documents
curl "http://localhost:3456/api/v1/knowledge/documents?limit=1000"

# Then search within one
curl "http://localhost:3456/api/v1/knowledge?q=networking&uriFilter=https%3A%2F%2F..."
```

---

## ⚙️ **Parameter Validation Rules**

### `q` or `query` Parameter
- ✅ **Must be** non-empty string
- ✅ **Can be** natural language question or keywords
- ✅ **Examples:** "Kubernetes pod", "How do I scale?", "scheduling algorithm"
- ✅ **At most** 2,000 characters (issue #345)
- ❌ **Invalid:** Empty string, whitespace-only, over 2,000 characters (400 `QUERY_TOO_LONG`)

### `limit` Parameter
- ✅ **Must be** positive integer (1 or higher)
- ✅ **Default:** 20 for search/ask, 10000 for documents
- ✅ **Can be** 1 to 1000 (practical limits)
- ❌ **Invalid:** 0, negative, non-integer

### `uriFilter` / `sourceIdentifier` Parameter
- ✅ **Must be** valid URI/string
- ✅ **Can be** URL-encoded
- ✅ **Must match** exactly (no wildcards)
- ❌ **Invalid:** Non-existent URIs (return empty results, not error)

---

## 📈 **Response Limits & Pagination**

```
GET /api/v1/knowledge?q=kubernetes&limit=100
                                      ^^^^
                                    Requested

Response:
├─ chunks: [up to 100 chunks]
├─ totalMatches: 1234 (total matching chunks)
└─ limit: 100 (what you requested)

Note: No offset parameter!
If you need more, request higher limit in one call.
```

---

## 🔄 **Search Behavior**

### **Semantic Search (Default)**
```bash
Query: "How do I deploy containers?"
└─ Finds: "Pod is the smallest deployable unit"
   (Understands meaning, not exact keywords)
```

### **Keyword Fallback**
```bash
Query: "container orchestration"
└─ Finds: Documents containing exact words
```

### **Combined Results**
```bash
Semantic matches (0.92 score)
+ Keyword matches (relevant)
= Unified sorted results (by relevance)
```

---

## 🚫 **What You CANNOT Query By**

- ❌ Chunk ID (chunks are internal)
- ❌ Metadata values (except via sourceIdentifier)
- ❌ Date range (no timestamp filter)
- ❌ Document size/word count
- ❌ Language
- ❌ Author
- ❌ Relevance score threshold (all results returned)

---

## 💡 **Query Tips**

### **Tip 1: Use natural language**
```bash
# Good ✅
curl "http://localhost:3456/api/v1/knowledge?q=how+do+I+create+a+service"

# Also works ✅
curl "http://localhost:3456/api/v1/knowledge?q=service+creation+kubernetes"

# Less effective ❌
curl "http://localhost:3456/api/v1/knowledge?q=svc"
```

### **Tip 2: Request higher limit for context**
```bash
# For AI synthesis (ask)
curl -X POST http://localhost:3456/api/v1/nlp/queries \
  -d '{"query": "...", "limit": 50}'  # More context for AI

# For manual review (search)
curl "http://localhost:3456/api/v1/knowledge?q=...&limit=20"  # 20 is good
```

### **Tip 3: Use uriFilter for precision**
```bash
# Find concept in specific document
curl "http://localhost:3456/api/v1/knowledge?q=lifecycle&uriFilter=https%3A%2F%2F..."
```

### **Tip 4: Combine methods**
```bash
# Step 1: List documents
curl "http://localhost:3456/api/v1/knowledge/documents"

# Step 2: Get URI of interest
# ...find the URI...

# Step 3: Search within that document
curl "http://localhost:3456/api/v1/knowledge?q=...&uriFilter=https%3A%2F%2F..."
```

---

## 📋 **Complete Query Parameter Reference**

```
GET /api/v1/knowledge
├── q=<string>                (Required) Search query
├── limit=<integer>           (Optional) Max results (default: 20)
└── uriFilter=<string>        (Optional) Filter to URI

GET /api/v1/knowledge/documents
├── sourceIdentifier=<string> (Optional) Filter by source
└── limit=<integer>           (Optional) Scan limit (default: 10000)

POST /api/v1/nlp/queries
├── query=<string>            (Required) Question
├── limit=<integer>           (Optional) Context chunks (default: 20)
└── uriFilter=<string>        (Optional) Filter to URI

DELETE /api/v1/knowledge/source/:sourceIdentifier
└── sourceIdentifier=<string> (Required in path) Document URI

POST /api/v1/knowledge/source/:sourceIdentifier/reingest
└── sourceIdentifier=<string> (Required in path) Alphanumeric/hyphen/underscore only
```

---

## ✅ **Quick Checklist**

- ✅ Search: Use `q` parameter
- ✅ Limit results: Use `limit` parameter
- ✅ Filter to one document: Use `uriFilter` parameter
- ✅ List documents: Use `/documents` endpoint
- ✅ Get AI answer: Use `POST /api/v1/nlp/queries`
- ✅ Delete by URI: Use `/source/:uri` endpoint
- ✅ URL-encode special characters in URIs
- ✅ Natural language queries work best

---

**All query parameters are optional except where marked as Required.**
