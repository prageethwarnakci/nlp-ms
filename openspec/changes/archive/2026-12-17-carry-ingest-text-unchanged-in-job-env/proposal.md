## Why

A Job-mode knowledge ingest carries the caller's uri, content and metadata in env `value`s of the ingestion Job's container, and two things about that channel were not handled.

- Kubernetes reads an env `value` as a template: `$$` becomes `$`, `$(NAME)` becomes the value of an earlier variable or of a service variable, and, before Kubernetes 1.36, a `$` before a non-ASCII character breaks that character. A document with a shell snippet such as `echo $$` was stored changed, with no error (GitHub issue #712).
- A container's environment cannot hold U+0000. Such content was accepted, a Job was submitted, its pods could not start, and the caller got a late 500 that named no cause (GitHub issue #629).

## What Changes

- The Job builder writes each `$` of the three values as `$$`, so the worker reads exactly what was sent.
- The byte limits of #617 (131,043, 131,042, 131,047 and the annotation bound) count each value as the Job writes it, each `$` twice. The messages say so.
- A U+0000 in the content or the uri of a Job-mode ingest is refused with `INVALID_CONTENT` (400 on REST, the tool's error result on MCP) before any Job is submitted, with a message that names the cause. The metadata needs no rule: its JSON text writes a U+0000 as `\u0000`.
- The REST `INVALID_CONTENT` error gains two optional numbers, `contentNulIndex` and `uriNulIndex`.

## Capabilities

### New Capabilities

- `knowledge-ingestion-job-caller-text`: what the ingestion Job does with the caller's text on the way to the worker.

### Modified Capabilities

None in `openspec/specs/`. The limits of the change `ingest-job-content-byte-limit` (not yet synced) now count bytes as written; the new capability states it.

## Impact

- Code: `src/core/knowledge-ingestion-limits.ts`, `src/core/knowledge-ingestion-job.ts`, `src/core/knowledge-ingestion-job-error.ts`, `src/core/knowledge-ingest-conflict.ts`, `src/interfaces/request-limits.ts`, `src/interfaces/rest-api.ts`, `src/interfaces/schemas/knowledge.ts`, `src/tools/manage-knowledge.ts`.
- The Job's shape (its fields, variables and their order) is unchanged, so the admission policy planned for #659 is not affected. `AI_PROVIDER_KEY` (#711) is not touched.
- MCP tool schemas and REST paths: unchanged. Direct mode and the git sync: unchanged.
- No migration; reverting the PR restores the old behaviour.
