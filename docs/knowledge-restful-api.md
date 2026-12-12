# RESTful Knowledge Base API (PRD #356)

## Overview

The Knowledge Base management has been refactored from SOAP-style RPC endpoints to fully RESTful REST API using HTTP verbs and standard resource URLs.

## API Endpoints

All endpoints are at `/api/v1/knowledge` base path.

### 1. Ingest Document (Create)

```
POST /api/v1/knowledge
```

**Description:** Ingest a document into the knowledge base. Document is automatically chunked, embedded, and stored for semantic search.

**Request:**
```json
{
  "content": "Document text to ingest. Can be markdown, plain text, or any content.",
  "uri": "https://github.com/org/repo/blob/main/docs/example.md",
  "metadata": {
    "source": "github",
    "project": "kubernetes",
    "version": "1.0"
  }
}
```

**Required Fields:**
- `content` (string): Document content, not empty or whitespace-only; at least 50 characters after trimming and at most 10,485,760 characters as sent (see [Content length](#content-length))
- `uri` (string): Valid URL identifying the document

**Optional Fields:**
- `metadata` (object): Custom metadata to store with chunks

**Response (Success):**
```json
{
  "success": true,
  "data": {
    "uri": "https://github.com/org/repo/blob/main/docs/example.md",
    "chunksCreated": 5,
    "contentLength": 1234,
    "message": "Document ingested successfully"
  },
  "meta": {
    "timestamp": "2026-06-23T10:30:45.123Z",
    "requestId": "rest_1719141045123_ee8a9bbe-ae4a-40c6-9fec-e9a72b9c30d4",
    "version": "v1"
  }
}
```

**Example curl:**
```bash
curl -X POST http://localhost:3000/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -d '{
    "content": "Kubernetes is a container orchestration platform.",
    "uri": "https://github.com/kubernetes/kubernetes/README.md",
    "metadata": {"source": "github"}
  }'
```

**Status Codes:**
- `200 OK` - Document ingested successfully
- `400 Bad Request` - Missing or invalid required fields, or `INVALID_CONTENT` (content length out of bounds)
- `503 Service Unavailable` - Plugin system not available
- `500 Internal Server Error` - Ingestion failed

#### Content length

Both bounds count characters (JavaScript string length), not bytes:
- **Minimum:** 50 characters after trimming, from `knowledge.validation.minContentLength`.
- **Maximum:** 10,485,760 characters as sent, from `knowledge.validation.maxContentLength`.

Content outside them gets 400 `INVALID_CONTENT`, and nothing is stored:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_CONTENT",
    "message": "Content must be at least 50 characters",
    "details": {
      "contentLength": 49,
      "minLength": 50
    }
  },
  "meta": {
    "timestamp": "2026-12-05T04:07:07.774Z",
    "requestId": "rest_1796443627773_78f167d4-1de9-4dfb-b355-fccec2c914b5",
    "version": "v1"
  }
}
```

Over the maximum, the message is `Content must not exceed 10485760 characters` and `details` carries `maxLength` instead of `minLength`.

**The MCP ingest applies the same rule (issue #345).** The `manageKnowledge` MCP tool's `ingest` operation calls the same check, so it gives the same message. Its error result carries the details beside the message:

```json
{
  "success": false,
  "error": {
    "message": "Content must be at least 50 characters",
    "code": "INVALID_CONTENT",
    "operation": "ingest",
    "contentLength": 49,
    "minLength": 50
  }
}
```

⚠️ **Behavior change for MCP callers:** before #345, the MCP ingest checked only that `content` was present, so it accepted content under 50 characters. It now refuses that, and whitespace-only content, with `INVALID_CONTENT`, as REST always has. The git-sync and ingestion-job workers do not go through the tool and are unchanged.

*Capture note:* both answers were taken from a local nlp-ms process built from #345, not a cluster, with the default limits and 49 characters of content.

---

### 2. Search Knowledge Base (Read)

```
GET /api/v1/knowledge?q=<query>&limit=<limit>&uriFilter=<uri>
```

**Description:** Search the knowledge base semantically. Returns chunks ranked by relevance score.

**Query Parameters:**
- `q` (string, **required**): Search query (keywords or natural language question), at most 2,000 characters. `query` is an alias.
- `limit` (integer, optional): Maximum chunks to return (default: 20, min: 1)
- `uriFilter` (string, optional): Filter results to specific document URI

**Response (Success):**
```json
{
  "success": true,
  "data": {
    "chunks": [
      {
        "id": "uuid-based-chunk-id",
        "content": "Kubernetes is a container orchestration platform...",
        "uri": "https://github.com/kubernetes/kubernetes/README.md",
        "score": 0.95,
        "chunkIndex": 0,
        "totalChunks": 3,
        "metadata": {"source": "github"}
      }
    ],
    "totalMatches": 1,
    "limit": 20
  },
  "meta": {
    "timestamp": "2026-06-23T10:30:45.123Z",
    "requestId": "rest_1719141045123_0a8fb67d-89fc-4e53-a316-0107fd14ee4d",
    "version": "v1"
  }
}
```

**Example curl:**
```bash
# Basic search
curl "http://localhost:3000/api/v1/knowledge?q=kubernetes+deployment"

# With limit
curl "http://localhost:3000/api/v1/knowledge?q=pod&limit=10"

# With URI filter
curl "http://localhost:3000/api/v1/knowledge?q=pod&uriFilter=https%3A%2F%2Fgithub.com%2Fkubernetes%2Fkubernetes%2FREADME.md"
```

**Status Codes:**
- `200 OK` - Search completed (even if no results)
- `400 Bad Request` - Missing or invalid query parameter, or `QUERY_TOO_LONG`
- `503 Service Unavailable` - Plugin system not available
- `500 Internal Server Error` - Search failed

**Query length (issue #345):** a query over 2,000 characters is refused before it is embedded or searched, with 400 `QUERY_TOO_LONG`. Only its length is logged. The `manageKnowledge` MCP tool's `search` operation applies the same limit.

```json
{
  "success": false,
  "error": {
    "code": "QUERY_TOO_LONG",
    "message": "The query is 2001 characters long; at most 2000 are accepted. Please shorten it.",
    "details": {
      "queryLength": 2001,
      "maxLength": 2000
    }
  },
  "meta": {
    "timestamp": "2026-12-05T04:07:07.772Z",
    "requestId": "rest_1796443627772_778494ae-1069-4f44-87d0-330be144099a",
    "version": "v1"
  }
}
```

*Capture note:* taken from a local nlp-ms process built from #345, not a cluster, with a 2,001-character `q`. Before #345, an over-long query was not refused.

**Notes:**
- Returns empty `chunks` array if no matches found
- `score` ranges from 0 to 1 (higher = more relevant)
- Default limit is 20, can be increased for comprehensive search
- Empty result is NOT an error (HTTP 200)

---

### 3. Delete All Documents (Delete)

```
DELETE /api/v1/knowledge
```

**Description:** Permanently delete all chunks from the knowledge base. This operation cannot be undone.

**Response (Success):**
```json
{
  "success": true,
  "data": {
    "chunksDeleted": 42,
    "message": "Successfully deleted all 42 knowledge base chunks",
    "confirmation": "All knowledge base chunks have been permanently removed from the Vector DB"
  },
  "meta": {
    "timestamp": "2026-06-23T10:30:45.123Z",
    "requestId": "rest_1719141045123_c009c357-7ee8-4cbf-a34a-1cbcf64a1aab",
    "version": "v1"
  }
}
```

**Example curl:**
```bash
curl -X DELETE http://localhost:3000/api/v1/knowledge
```

**Status Codes:**
- `200 OK` - Successfully deleted (even if 0 chunks deleted)
- `503 Service Unavailable` - Plugin system not available
- `500 Internal Server Error` - Deletion failed

**Important Notes:**
- **Operation is permanent** - No way to recover deleted chunks
- **Idempotent** - Running twice is safe (second time deletes 0 chunks)
- Returns `chunksDeleted: 0` if knowledge base already empty
- Useful for testing, but should require careful consideration in production

---

## Related Endpoints

### List Documents
```
GET /api/v1/knowledge/documents?sourceIdentifier=<id>&limit=10000
```
List deduplicated documents with metadata and chunk counts.

### Ask a Question
```
POST /api/v1/nlp/queries
```
Ask a natural language question and get AI-synthesized answer from the intent domain knowledge base.

**MCP availability:** Also exposed as the `askQueries` MCP tool
(`src/tools/knowledge-ask.ts`), enabling agent/TUI clients to ask the
knowledge base a question directly, sharing the same underlying handler as
this REST endpoint. Ingest, search and delete are on MCP too, as operations
of the `manageKnowledge` tool (`src/tools/manage-knowledge.ts`): `ingest`,
`search`, `deleteByUri`, `deleteAll`, `listVersions` and `rollback`. Listing
documents and deleting by source are REST-only.

The `query` is at most 2,000 characters, on both. A longer one gets 400 `QUERY_TOO_LONG` over REST, with the same body as the search above, before any search or AI call (issue #345). Over MCP, `askQueries` answers `success: false` with the same `error`. The sub-queries the service writes for itself are not limited.

### Delete by Source
```
DELETE /api/v1/knowledge/source/<sourceIdentifier>
```
Delete all chunks for a specific document (used by controller for cleanup).

---

## Response Format

All endpoints return a consistent JSON response structure:

```json
{
  "success": true/false,
  "data": { /* operation-specific data */ },
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable error message",
    "details": { /* optional */ }
  },
  "meta": {
    "timestamp": "ISO 8601 timestamp",
    "requestId": "unique request identifier",
    "version": "v1"
  }
}
```

**Common Error Codes:**
- `BAD_REQUEST` - Invalid input parameters
- `INVALID_CONTENT` - Ingest content shorter or longer than the content limits (400)
- `QUERY_TOO_LONG` - Search or ask query over 2,000 characters (400)
- `PLUGIN_UNAVAILABLE` - Knowledge base system not initialized
- `SEARCH_ERROR` - Search operation failed
- `INGEST_ERROR` - Document ingestion failed
- `DELETE_ERROR` - Deletion operation failed

**An unexpected failure never returns the underlying error's text (issue #375).** When a route or a tool fails with an
exception it did not expect, the 500 answer keeps its code (`SEARCH_ERROR`, `INGEST_ERROR`, `DELETE_ERROR`,
`LIST_VERSIONS_ERROR`, `ROLLBACK_ERROR`, `DELETE_SOURCE_ERROR`, `LIST_DOCUMENTS_ERROR`), its fixed message and its shape.
`details.error`, which used to hold the exception's text, holds `An unexpected error occurred while <what failed>
(requestId <id>)`, with the same `requestId` as `meta.requestId`. The exception's text, bounded and with credential-shaped
values redacted, is in the server's error log line with that `requestId`. The same holds for the MCP tools:
`manageKnowledge` (`error.error`) and `askQueries` (`SYNTHESIS_ERROR`, `details.error`) carry that text in place of the
exception's, and `resolveIntent`, `dispatchIntent` and `version` (and `POST /api/v1/nlp/resolutions`, `/dispatches` and
`GET /api/v1/version`, as `EXECUTION_ERROR`) return it as the message. Controlled errors are unchanged: a validation
message, a refused rollback, a capped read or an ingest conflict still says what happened.

**Nor does a failure return a dependency's own text (issue #385).** Some failures carried the text of the agentic-tools
plugin, kubectl or the AI provider as data rather than as an exception. They now answer the same fixed text, `An
unexpected error occurred while <what failed> (requestId <id>)`, and the dependency's text goes to the server's error log
line with that `requestId`. Every code, status, message and shape is otherwise unchanged:
- A search, or a direct-mode ingest, that the plugin answers with an error (Qdrant or the chunker failed): `error.error` of
  `manageKnowledge`, which `GET /api/v1/knowledge` and `POST`/`PUT /api/v1/knowledge` return in `details`, holds the fixed
  text. The message (`Search failed`, `Document chunking failed`, `Failed to initialize knowledge collection`,
  `Failed to store chunk`) stays. The `requestId` it names is the tool's own, which the server log carries.
- `GET /api/v1/knowledge/documents`, when the plugin answers with an error: the 500 `LIST_DOCUMENTS_ERROR` message is the
  fixed text, with the same `requestId` as `meta.requestId`.
- `DELETE /api/v1/knowledge/source/:sourceIdentifier`, when the plugin cannot query or delete the source's chunks: the 500
  `DELETE_SOURCE_ERROR` keeps its message (`Failed to query chunks for deletion`, `Failed to delete chunk`) and its other
  details (`chunkId`, `chunksDeletedBeforeFailure`), and `details.error` holds the fixed text.
- A Job-mode ingest whose Job could not be submitted, read or parsed: `message` and `error.error` hold the fixed text. The
  runner's own messages still reach the caller: a Job that reported the Failed condition or timed out
  (`Knowledge ingestion job did not complete ...`, with its pod diagnostics: the pod summary and, when the failed pod
  printed one, the worker's failure result, never a line of the worker's log; see the next paragraph), a Job with no
  succeeded pod or no result, and the worker's own result.
- `askQueries`, when the AI cannot synthesize an answer: `answer` is `AI answer synthesis failed (An unexpected error
  occurred while synthesizing the answer (requestId <id>)). Returning matched knowledge base chunks below.`, with the
  chunks and sources as before. The AI's search tool no longer hands the AI the plugin's error text either.
- An MCP tool whose handler throws past its own error handling: the answer is still `isError` with one text item,
  `An unexpected error occurred while running the <tool> tool (requestId <id>)`, not the exception's message.

The service's own reasons still say what happened, for example `Plugin system not available` (503 `PLUGIN_UNAVAILABLE`).

**A failed Job's message carries the worker's result, never its log (issue #400).** When a Job-mode ingest fails because the
Job reported the Failed condition or timed out, the message holds the Job's pod summary and, only when the failed pod's
last log line is the worker's own failure result, that result's message after `<pod> result:`: one line, at most 500
characters, with credential-shaped values redacted. Nothing else of the worker's log reaches the caller, so the message
holds no timestamp, component name, request detail or plugin text from it. A worker that crashed before it printed a
result (a stack trace, a missing environment variable) gives only `pods: <summary>`. The failed pod's last 50 log lines go
to the server log instead, once, as the warning `Knowledge ingestion job failed pod log tail`; how to find it is in
[Knowledge Ingestion Job Wait](troubleshooting.md#knowledge-ingestion-job-wait). The prefix `Knowledge ingestion job did not
complete`, the `(pods: ...)` wrapper, the closing `: the Job reported the Failed condition` or `: timed out after <n>s`, the
HTTP status, the `INGEST_ERROR` code and the response shape are unchanged. The same text is in `error.message`,
`error.details.message` and `error.details.error`.

**A completed Job whose result is a failure (issue #401).** When the Job reported `Complete` but the worker's last log line is
its own failure result (`{"success":false,"error":{"message":...}}`), the message is `Knowledge ingestion job failed:
<message>`, or `Knowledge ingestion job failed` alone when the result has no usable message. It used to start with
`Failed to parse knowledge ingestion job output`, which sent operators looking for a malformed log line when the line had
parsed. `<message>` is the worker's message as one line of at most 500 characters with credential-shaped values redacted,
the same bound as in a failed Job's message above (best effort: a bare token with no key, such as a bare JWT or `sk-` key, is not recognised). `Failed to parse knowledge ingestion job output` is now reserved for a
last log line that is not a result (not JSON, or JSON that is neither an object with a truthy `success` nor an object with `success` of `false`; a truthy `success` that is not the boolean `true` is still read as a success, as before); a caller sees that one as the fixed text naming the `requestId`, not the parser's own.
The HTTP status, the `INGEST_ERROR` code and the response shape are unchanged. A conflict result (HTTP 409) is narrowed separately, below (GitHub issue #480).

Captured from a live run on the integration cluster: `POST /api/v1/knowledge` with valid frontmatter and an empty body
answered HTTP 500 with code `INGEST_ERROR`, and `error.message` was this (355 characters; the em dash is in the worker's own
message):

```text
Knowledge ingestion job did not complete (pods: kb-ingest-ingestfail-1796560084348-b1d210b542260d22-h65jg=Failed kb-ingest-ingestfail-1796560084348-b1d210b542260d22-z8k6c=Failed; kb-ingest-ingestfail-1796560084348-b1d210b542260d22-h65jg result: Document body is empty after stripping frontmatter — nothing to ingest): the Job reported the Failed condition
```

**A conflict of two concurrent ingests of one `uri` (HTTP 409, GitHub issue #480).** `POST` and `PUT /api/v1/knowledge`
answer HTTP 409 with `error.code` `INGEST_SUPERSEDED` or `INGEST_VERSION_CONFLICT` when a concurrent ingest of the same
`uri` won (see [Concurrent ingests of one uri](knowledge-ingestion-architecture.md#concurrent-ingests-of-one-uri-github-issue-246)).
In direct mode and in job mode alike, the body holds a fixed `message` for the code and only these `details`, whatever the
ingest or the worker's result said: `message` (the same fixed text), `operation` (`ingest`), `code`, and, when the result
carried them as a whole number or a boolean, `version`, `currentVersion`, `retired` and `attempts`; a job-mode body also has
`error`, a copy of the message. The worker's own message, the `uri` and any other field of its error object are not in the
body, so a client that read the message text for the version numbers reads `details.version` and `details.currentVersion`
instead, and one that read `details.uri` uses the `uri` it sent. The status, the codes and the other keys are unchanged. The
fixed texts are `Could not claim a version for this document: other ingests of the same uri claimed the version it derived on
every attempt. Nothing was stored; retry the ingest.` for `INGEST_VERSION_CONFLICT` and `This document was stored, but a
concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace
the current version; the details give its version and the current one.` for `INGEST_SUPERSEDED`.

Produced by running `classifyIngestFailure` (the function the route answers with) on a worker error object that also carried
a raw message, a `uri` and a field named `other` (the envelope's `meta` is left out; it is the standard one). A live run on
the integration cluster was not made for this change:

```json
{
  "success": false,
  "error": {
    "code": "INGEST_SUPERSEDED",
    "message": "This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace the current version; the details give its version and the current one.",
    "details": {
      "message": "This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace the current version; the details give its version and the current one.",
      "operation": "ingest",
      "code": "INGEST_SUPERSEDED",
      "version": 2,
      "currentVersion": 3,
      "retired": true
    }
  }
}
```

---

## Design Principles

### RESTful Design
- **POST** for creation (ingest documents)
- **GET** for retrieval (search documents)
- **DELETE** for destruction (delete all)
- HTTP verbs match CRUD semantics
- Single resource endpoint `/api/v1/knowledge`

### vs Previous SOAP-style Design
```
OLD (SOAP/RPC-style):
POST /api/v1/tools/manageKnowledge
{
  "operation": "ingest",
  "content": "...",
  "uri": "..."
}

NEW (RESTful):
POST /api/v1/knowledge
{
  "content": "...",
  "uri": "..."
}
```

### Response Consistency
- All successful responses include `meta` with `timestamp`, `requestId`, `version`
- All error responses include `error.code` and `error.message`
- HTTP status codes follow REST conventions
- Empty results (no matches) return HTTP 200, not 404

---

## Testing

### Unit Tests
```bash
npm run test:unit -- tests/unit/interfaces/knowledge-rest-api.test.ts
```

Validates:
- Request schema validation
- Response schema structure
- Required vs optional fields
- Error handling

### Integration Tests
```bash
npm run test:integration -- tests/integration/interfaces/knowledge-rest-api.test.ts
```

Tests:
- Full HTTP API with live MCP server
- End-to-end workflows
- Concurrent requests
- Performance characteristics

---

## Implementation Notes

### Handler Methods
- `handleKnowledgeIngest()` - POST/PUT handler
- `handleKnowledgeSearch()` - GET handler
- `handleKnowledgeDelete()` - DELETE handler (deleteByUri when `?uri=` is present, deleteAll otherwise)

### Route Registration
Routes are registered in `src/interfaces/routes/index.ts` with full OpenAPI schema support.

### Tool Delegation
All handlers delegate to `manageKnowledge` MCP tool which handles:
- Document chunking
- Embedding generation
- Vector DB operations
- Error handling

### Backward Compatibility
- The old RPC-style catch-all (`POST /api/v1/tools/manageKnowledge`) has been removed
- The interim `POST /api/v1/knowledge/operations` escape hatch has also been removed. It
  existed only because the RESTful endpoints didn't call `checkToolAccess` and had no
  `deleteByUri` equivalent — both gaps are now closed directly on the RESTful routes:
  every `/api/v1/knowledge*` handler calls `enforceKnowledgeAccess()` (RBAC), and
  `DELETE /api/v1/knowledge?uri=<uri>` performs deleteByUri (omitting `uri` deletes everything)

---

## Performance Considerations

- **Search limit**: Default 20, increase for more results (trade-off: latency vs relevance)
- **Concurrent requests**: Tested with 10+ simultaneous searches
- **Large documents**: Tested with 1MB+ ingestion
- **Empty KB**: Delete is idempotent and fast on empty database

---

## Security Notes

- RBAC-enforced: every handler calls `enforceKnowledgeAccess()` (SubjectAccessReview via
  `checkToolAccess`) — `execute` verb for search/list, `apply` for ingest/delete/reingest.
  Token-based (non-OAuth) callers bypass this check, matching the rest of the REST API.
- `DELETE /api/v1/knowledge` (no `uri`) is irreversible
- Document URIs are stored and exposed in responses
- Metadata is user-provided and not validated for content

---

## Changelog

**PRD #356 - Knowledge Base System with RESTful Design**
- ✅ Replaced SOAP-style RPC with RESTful endpoints
- ✅ Single resource URL (`/api/v1/knowledge`) with HTTP verbs
- ✅ Added comprehensive unit tests (21 tests)
- ✅ Added integration tests for full workflow
- ✅ Consistent response format across all endpoints
- ✅ Proper error handling and status codes
- ✅ Full schema validation with Zod
