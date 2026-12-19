## Why

GitHub issue #554 (found in the review of #549, CR-001). `downstream_response` stores the downstream service's whole response body as JSONB and nothing bounds it: `executeRequest` reads the body with no limit, and #549 cleaned the JSON columns but left their size open. A probe stored 2,000,000 characters without an error. The row is read back whole: the audit REST handlers run `SELECT *`, return up to 100 rows a page and cache the page in Redis. No query reads inside a JSON column (design Context).

The issue leaves the policy to the owner ("what the audit REST API must keep; list the options with their effect on audit-query-service and decide"). The owner has not decided: this change builds the recommended option so the decision is concrete, and its pull request is held (AGENTS.md "Human design gate", design D8).

## What Changes

- One place decides, `toJsonbParam` in `src/db/audit-repository.ts`, which every JSON column of both audit rows goes through, after the #529 clean. When the compact JSON text a column would store is over `AUDIT_JSON_MAX_BYTES` (65,536 bytes of UTF-8, 64 KiB), the column stores a marker in its place: `{"_truncated": true, "original_bytes": <n>, "sha256": "<hex>"}`, the size in bytes and the SHA-256 of that text. A value at or under the bound, a `null` and every text column are stored exactly as before.
- Nine columns are covered because they share the helper: `downstream_response`, `error_detail` and `operation_class_mismatch` of `dispatches`; `entity_confidence`, `constraints`, `targets`, `request_body`, `warnings` and `errors` of `resolutions`. `downstream_response` is the one column whose size a downstream service decides (design D3).
- Spec: the `bounded-ai-text` requirement that says the dispatches JSON columns "SHALL NOT be cut" is modified, and one requirement is added (the delta in this change).
- Docs (`docs/nlp-dev-cluster-commands.md`, the audit trail section) and a changelog fragment.
- Not changed: the result the caller gets (the body is returned whole), what `executeRequest` reads, the REST paths, the response schema (`AuditRowSchema` is `z.record(z.string(), z.unknown())`), the audit query service, the tables and the migrations, the retention purge, and rows already stored.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `bounded-ai-text`: one requirement modified (the JSON columns are no longer "not cut") and one added, next to the audit row requirements it already holds.

## Impact

- Code: `src/db/audit-repository.ts` (`toJsonbParam`, the exported constant, one comment); comments in `src/tools/dispatch-intent.ts` and `src/db/audit-types.ts` that said the JSON columns are not cut.
- Tests: `tests/unit/db/audit-json-size-bound.test.ts` (new; the bound on the bound parameters, no Docker); `tests/unit/db/audit-repository.test.ts` and `tests/unit/db/audit-query-service.test.ts` (real Postgres 16 through testcontainers: the marker is stored as JSONB and read back by the query service); `tests/unit/interfaces/audit-rest-oversized-json.test.ts` (new; the real REST handlers on a real Postgres: the response carries the marker and none of the body, and a repeat is served by the cache with the same marker); the title of one mapper test that said the body "has no bound". The mirror job `audit-trail-e2e` exercises the unchanged insert path end to end with values under the bound.
- Consumers: nothing in this repository reads inside a JSON column. A client of the audit REST API that displays `downstream_response` shows the marker for an oversized row. No response schema or path changes (design D1).
- No migration. Reverting the pull request restores unbounded storing and undoes nothing; rows written while it was in force keep their markers, which are valid JSON.
- Known limitations: a very large downstream answer can no longer be replayed from its audit row (its size and digest remain); `executeRequest` still reads the whole body into memory (option 3, out of scope); rows stored before this change stay whole until the retention purge deletes them.
