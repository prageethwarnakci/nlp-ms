## Why

A Job-mode knowledge ingest (the only mode the chart sets) puts the whole document in one environment variable of the Job, `KNOWLEDGE_INGESTION_CONTENT` (`buildWorkerEnv`, `src/core/knowledge-ingestion-job.ts`), and submits the Job with client-side `kubectl apply -f -`. The only size check before that counts characters, at most 10,485,760 (`checkKnowledgeContentLength`, `src/interfaces/request-limits.ts`). Two limits sit far below it, and both were measured on the real Kind cluster `nlp-ms-test` (kubectl 1.36.0, server 1.35.0, kernel 7.0.0-44, page size 4,096) for GitHub #617:

- **One environment string over 131,072 bytes cannot be exec'd.** A value of 131,043 UTF-8 bytes runs and 131,044 fails (43,681 × U+20AC runs, 43,682 fails). The pod ends `StartError`, exit 128, with an empty log, and the Job is `Failed` (`BackoffLimitExceeded`) about 13 s after it was created. The caller waits 13-20 s and gets 500 `INGEST_ERROR` `Knowledge ingestion job did not complete (pods: …=Failed): the Job reported the Failed condition`, with no cause.
- **Client-side apply copies the object into the `last-applied-configuration` annotation, and the API server caps all annotations of an object together at 262,144 bytes.** The error is `metadata.annotations: Too long: may not be more than 262144 bytes`. Plain ASCII content is accepted up to 259,953 bytes; ordinary markdown up to 253-256 KB; escape-heavy markdown only up to about 197 KB, because the annotation holds the content JSON-escaped (`<`, `>` and `&` become 6-byte escapes). A refused apply throws a plain `Error`, so the caller gets only the fixed `An unexpected error occurred while ingesting the document (requestId …)` (Engram #1057).

So a document of 131,044 bytes or more that passed the request and character validation (the character limit is 10,485,760, far above) then failed late with a 500 that named no cause: either the cluster took the Job and its pod could not start, or, for a document large enough or escape-heavy enough that the apply's copy of the Job exceeded the annotation limit, the cluster refused the Job at once. Which of the two depends on the content and on the rest of the Job, not on the document's size alone. The knowledge base itself holds such a document (`baseline/intent/e2e/use-cases/vortex-intents.md`, 168,658 bytes) that KB-sync ingests in process; a REST or MCP ingest of the same file cannot succeed in Job mode.

## What Changes

- **A byte limit for Job-mode content, checked before any Job is submitted.** Content whose UTF-8 length is over 131,043 bytes is refused in Job mode with a controlled `INVALID_CONTENT` error whose message names the limit in bytes. The limit is derived (131,072 minus the bytes of `KNOWLEDGE_INGESTION_CONTENT=` and one NUL), not typed, so renaming the variable keeps it right. It is checked in `handleIngestOperation`, where the mode is known, and again in the manifest builder so no caller can build an oversized Job. REST answers 400 instead of 500; MCP returns the tool's existing error result.
- **A second guard for the annotation limit.** Content within the byte limit can still escape to up to six times its size. A conservative upper bound of the `last-applied-configuration` annotation is computed from the manifest, and the ingest is refused in the same controlled way when it would exceed 262,144 bytes, so every content within the byte limit either succeeds or is refused before a Job is submitted.
- **Direct mode and KB-sync are unchanged.** Direct mode keeps the 10,485,760-character limit; KB-sync ingests in process and never goes through the shared content check, so it has no character limit of its own and is not touched. The Job still goes through `kubectl_apply`.
- **Docs and specs say what the limit is.** The REST and MCP docs, the quick reference, the knowledge-base tool page and the ingestion architecture page state the Job-mode byte limit; the claim that Job mode is for "large-document" ingestion and a stale example Job are corrected.
- **Not breaking.** The refusal reuses the existing code `INVALID_CONTENT` and its 400 status; no MCP tool schema changes and no REST path or status changes. The REST error schema's `details` gains optional numbers (`contentBytes`, `metadataBytes`, `uriBytes`, `maxBytes`, `annotationBytes`, `maxAnnotationBytes`) and keeps `contentLength`, which is additive. Changelog fragment type `bugfix`.
- **Not in this change (follow-up issue, needs a human):** passing the content to the worker through a per-ingest Secret mounted as a file, which would lift the limit to about 1 MiB. See design D4.

## Capabilities

### New Capabilities
- `knowledge-ingestion-job-content-limit`: the largest content a Job-mode ingest accepts, in UTF-8 bytes, where it is checked, what the caller sees when content is over it, and the second guard on the manifest's last-applied annotation.

### Modified Capabilities

- `request-input-limits`: the requirement "The MCP knowledge-base ingest applies the same content-length rule as REST" says content at exactly `KNOWLEDGE_CONTENT_MAX_LENGTH` characters is not refused with `INVALID_CONTENT`. That stays true in direct mode; in Job mode such content (10,485,760 bytes of ASCII) is now refused by the byte limit. The requirement is restated with the character bounds as the whole rule in direct mode, the byte limit named as a further rule in Job mode, and the "at the maximum" scenario split by mode. Its other requirements (the body cap, `resolveIntent`, `sessionId`, the query limit) are unchanged: the body cap stays derived from the character limit, and a maximum-length body still reaches the ingest handler, which now answers its 400.

(`knowledge-ingestion-job-wait` is not modified: it covers how a submitted Job is waited on, and no Job is submitted for refused content.)

## Impact

- `src/core/knowledge-ingestion-job.ts`: a named byte-limit constant next to the env name, a pure size check, the same check in `buildKnowledgeIngestionJobManifest`, and a controlled error type that carries its code and details.
- `src/tools/manage-knowledge.ts`: `handleIngestOperation` refuses before calling the runner in Job mode, with a structured log (`requestId`, `contentBytes`, `maxBytes`; never the content).
- `src/interfaces/schemas/knowledge.ts`: six optional numbers on the `INVALID_CONTENT` error's `details` (`contentBytes`, `metadataBytes`, `uriBytes`, `maxBytes`, `annotationBytes`, `maxAnnotationBytes`), for the OpenAPI document.
- `src/interfaces/rest-api.ts`: only if the route does not already answer a handler's `INVALID_CONTENT` with 400 (checked in the tasks).
- Tests: `tests/unit/core/knowledge-ingestion-job.test.ts`, `tests/unit/tools/manage-knowledge-input-limits.test.ts` (or a sibling file), `tests/integration/tools/manage-knowledge.test.ts`.
- Docs: `docs/knowledge-restful-api.md`, `docs/KNOWLEDGE_QUICK_REFERENCE.md`, `docs/ai-engine/tools/knowledge-base.md`, `docs/knowledge-ingestion-architecture.md`, `docs/analysis/deployment-configuration.md`; `changelog.d/ingest-job-content-byte-limit.bugfix.md`.
- No chart, RBAC, dependency or migration change; nothing to roll back beyond reverting the PR.
- Known limitation: Job mode still cannot ingest a document over 131,043 bytes (for example `vortex-intents.md`, 168,658 bytes); the caller now gets a clear 400 instead of a late 500 (for that file, one from a Job whose pod cannot start).
