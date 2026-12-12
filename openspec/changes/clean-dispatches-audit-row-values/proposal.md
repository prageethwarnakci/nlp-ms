## Why

The `dispatches` audit row has the hazards the `resolutions` row had before #484, #509 and #528 (GitHub issue #529, with the lone-surrogate comment). `insertDispatch` (`src/db/audit-repository.ts`) cleaned only `target_id` and `request_path`; every other value of the row is the caller's (the `requestId` and `operation` it posts back) or a downstream service's (its response body and its `id`), and is written as it came:

- A NUL in any other text column (`request_id`, `resolution_request_id`, `target_service`, `operation`, `outcome`, `downstream_id`), or a NUL or a lone UTF-16 surrogate anywhere in a JSON column (`downstream_response`, `error_detail`, `operation_class_mismatch`), makes Postgres reject the insert ("invalid byte sequence for encoding UTF8: 0x00", "unsupported Unicode escape sequence", "invalid input syntax for type json"). The write is fail-open, so the row is lost; three in a row open the circuit breaker the audit writes share.
- `resolution_request_id`, `operation` and `downstream_id` are btree-indexed (`migrations/002_create_dispatches_table.sql`). An incompressible value over about 2.7 KB fails the insert ("index row size 3016 exceeds btree version 4 maximum 2704", reproduced for each of the three on Postgres 16), and the row is lost the same way.

## What Changes

- `insertDispatch` cleans every text and JSON parameter in the one place the row is written, with the clean `insertResolution` already uses: each NUL in a text value, and each NUL and each lone surrogate in a JSON string value or object key, becomes U+FFFD. A valid surrogate pair is kept; a value without a NUL or a lone surrogate is stored exactly as before. The two helpers are shared by both inserts (the old, resolution-only names are gone).
- A new pure mapper, `buildDispatchAuditData` (`src/tools/dispatch-intent.ts`, the object `handleDispatchIntentTool` built inline before), cuts the three indexed identifier columns a caller or a downstream service writes (`resolution_request_id`, `operation`, `downstream_id`) to their first 128 characters (the bound `target_id` already has), with `boundAiText`'s identifier mode: only a cut, no trimming, flattening or redaction, so the record is always a prefix of the value. A value that is not a string is recorded as its text.
- Not changed: the result the caller receives, `request_id` (minted by the service), `target_service` and `outcome` (catalogue and tool status), the JSON columns' size (no cut), the table and the migrations, the REST audit API.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `bounded-ai-text`: two new requirements, next to the ones for the `resolutions` row.

## Impact

- Code: `src/db/audit-repository.ts` (the dispatch insert's parameters; the two clean helpers lose their `Resolution` name), `src/tools/dispatch-intent.ts` (`buildDispatchAuditData`, `recordedIdentifier`).
- Tests: `tests/unit/db/audit-repository.test.ts` (real Postgres via testcontainers: a control per rejection, every text column, every JSON column for a NUL and for a lone surrogate, the three indexed columns through the mapper with an unbounded control that loses the row; the fake-pool test that pinned the old "older columns are bound as posted" rule is reversed), `tests/unit/tools/dispatch-intent-audit-row-bounds.test.ts` (the mapper).
- Docs: `docs/nlp-dev-cluster-commands.md` (the dispatches audit section).
- MCP tool schemas, REST paths and shapes, the migrations: unchanged. No migration; reverting the PR restores the lost-row behaviour.
- Known limitations: `downstream_response` and `error_detail` hold the downstream body whole, with no size bound (they are unindexed JSONB, and cutting meaning-bearing JSON needs a documented limit that nothing defines today); an over-long identifier is cut, so an audit filter by it matches the stored prefix; two keys of one JSON object that differ only by the replaced characters collapse to one key (the later wins), as for the resolutions row.
