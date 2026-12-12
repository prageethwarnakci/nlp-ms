## MODIFIED Requirements

### Requirement: The MCP knowledge-base ingest applies the same content-length rule as REST
The `manageKnowledge` tool's `ingest` operation SHALL apply the knowledge-base content-length rule that `POST`/`PUT /api/v1/knowledge` applies:
- **Bounds:** the same bounds, read from the same settings (`KNOWLEDGE_CONTENT_MIN_LENGTH`, `KNOWLEDGE_CONTENT_MAX_LENGTH`) with the same defaults and fallbacks. The minimum counts characters after trimming, and the maximum counts characters as received. In direct mode these character bounds are the whole rule. When knowledge ingestion runs in Job mode, a further limit counted in UTF-8 bytes applies after them, defined by the `knowledge-ingestion-job-content-limit` capability; content that is within the character maximum can be over it.
- **Refusal:** content outside the bounds SHALL be refused with error code `INVALID_CONTENT` and the same message REST gives. The refusal SHALL be the tool's existing error result, `success: false` with `error.code`, `error.message` and `error.operation: 'ingest'`.
- **Nothing else runs:** for a refused ingest, nothing SHALL be stored, embedded or queued as a job.
- **Order:** a missing `content` or `uri` SHALL keep its existing answer.
- **REST unchanged:** REST SHALL keep its 400 `INVALID_CONTENT` response with its `contentLength` and `minLength`/`maxLength` details, unchanged, for content outside the character bounds.

#### Scenario: Over-long content over MCP
- **WHEN** the MCP tool `manageKnowledge` is called with `operation: 'ingest'`, a valid `uri` and content one character over `KNOWLEDGE_CONTENT_MAX_LENGTH`
- **THEN** the result has `success: false`, `error.code: 'INVALID_CONTENT'` and the message `Content must not exceed <max> characters`, and nothing is ingested, in direct mode and in Job mode alike

#### Scenario: Content at the maximum over MCP
- **WHEN** knowledge ingestion runs in direct mode (in Job mode see the next scenario) and the content is exactly `KNOWLEDGE_CONTENT_MAX_LENGTH` characters
- **THEN** no `INVALID_CONTENT` error is returned, and the ingest proceeds as today

#### Scenario: Content at the maximum over MCP in Job mode
- **WHEN** knowledge ingestion runs in Job mode and the content is exactly `KNOWLEDGE_CONTENT_MAX_LENGTH` characters of ASCII (10,485,760 bytes)
- **THEN** the character rule does not refuse it, and the Job-mode byte limit does: the result has `success: false` and `error.code: 'INVALID_CONTENT'`, its message names 131,043 bytes, and nothing is submitted as a Job

#### Scenario: Too-short content over MCP
- **WHEN** the content, after trimming, is one character under `KNOWLEDGE_CONTENT_MIN_LENGTH`
- **THEN** the result has `success: false`, `error.code: 'INVALID_CONTENT'` and the message `Content must be at least <min> characters`

#### Scenario: Content at the minimum over MCP
- **WHEN** the content, after trimming, is exactly `KNOWLEDGE_CONTENT_MIN_LENGTH` characters
- **THEN** no `INVALID_CONTENT` error is returned

#### Scenario: Both transports give the same answer
- **WHEN** the same over-long content is sent to `POST /api/v1/knowledge` and to the MCP ingest
- **THEN** REST answers 400 `INVALID_CONTENT` and MCP returns `error.code: 'INVALID_CONTENT'`, with the same message
