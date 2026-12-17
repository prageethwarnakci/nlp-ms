## Context

`audit-accepted-dispatch-overrides` (#237) made `insertDispatch` replace a NUL in `target_id` and `request_path`, and deliberately left the older columns alone ("design D2 and Risks"): a scope decision of that change, not a rule against cleaning them. #509 and #528 then cleaned the `resolutions` row in `insertResolution`, and #484 bounded its identifier columns in the mapper. Issue #529 asks for the same on `dispatches`.

## Goals / Non-Goals

**Goals:**
- No NUL and no lone surrogate in any value of a dispatches row can lose the row.
- No identifier column that a caller or a downstream service writes can exceed the btree limit and lose the row.
- A real value (a service-minted requestId, a catalogue operation, a downstream UUID) is stored as written, so audit filters keep matching.

**Non-Goals:**
- A size bound on `downstream_response`, `error_detail` or `operation_class_mismatch` (see D3).
- The result returned to the caller, the REST audit API, a migration.

## Decisions

### D1. One clean for both rows, applied in `insertDispatch`

The clean of `insertResolution` (NUL in text; NUL and lone surrogate in a JSON string value and key, through a `JSON.stringify` replacer) becomes the repository's only clean: `toTextParam` and `toJsonbParam`, used by both inserts. Applying it to every parameter of `insertDispatch` is the one place the row is written, as for resolutions. The old `toTextParam` and `toJsonbParam` were weaker (NUL only in two columns; no clean) and are removed. `target_service` and `outcome` are not caller-written, but are cleaned too: the rule is "every text parameter", so a later source cannot reopen the hole. `http_status` and the booleans are not text.

A lone surrogate in a TEXT column needs no clean (the driver stores U+FFFD already; the #528 control shows it), so the text helper stays NUL-only.

### D2. Bound three identifier columns, in the mapper, at 128 characters, cut only

Which columns can a caller or a downstream service write at length, and are indexed: `resolution_request_id` (the requestId the caller posts back, `idx_dispatches_resolution_request_id`), `operation` (the operation the caller posts, `idx_dispatches_operation`) and `downstream_id` (the `id` of the response body, `idx_dispatches_downstream_id`). `request_id` is minted by `generateRequestId` (55 characters), `target_service` is a catalogue value and `outcome` the tool's own status, so none needs a bound. Each of the three failed the insert at 3000 incompressible characters on Postgres 16 (the control in the test).

The bound is 128 characters with `boundAiText(..., { normalize: false })`, the form and the constant `target_id` already uses in the same file, not the 64-character normalising form of the resolutions columns. Why: these are exact-match filter and join values (`resolution_request_id` joins to `resolutions.request_id`; `downstream_id` is a downstream's own id, whose format this service does not own), so what is stored must be a prefix of the value, never a rewrite: no trimming, flattening or credential redaction. A real value is far under 128 (a requestId at most 55, an operation name a catalogue key, a UUID 36), so every filter by a real value still matches; a value the cut changes was never one. 128 characters are at most 512 bytes in a btree entry, a factor of five under the 2704 limit. Alternative rejected: `MAX_AI_IDENTIFIER_LENGTH` (64) with the marker, which would cut a downstream id of 65 to 127 characters that is legitimate and change its meaning for a filter.

The cut is in the mapper, as #484 did for resolutions, so the repository stays a plain writer and the mapper is pure and testable against a real database. `buildDispatchAuditData` is the object `handleDispatchIntentTool` built inline, moved unchanged apart from the three calls of `recordedIdentifier`. A non-string (a caller can post any JSON as `requestId`) is recorded as the text `boundAiText` makes of it; before, `pg` would send an array as a Postgres array literal, which can fail the insert.

### D3. The JSON columns are cleaned, not cut

`downstream_response` is the downstream service's response body. It is meaning-bearing, unindexed JSONB, and nothing in the service bounds a response body today (`executeRequest` in `src/clients/intent-management-client.ts` reads the whole body with `response.json()` or `response.text()`, and the dispatch tool returns it whole). Truncating JSON would either produce invalid JSON or need an invented summary format; a size limit is a product decision (what to keep of a large response), not a clean. So only NUL and lone surrogates are handled, which is what loses the row. A very large body remains stored whole (only Postgres' own JSONB limit bounds it); recorded as a known limitation, no issue opened here as it is a design question rather than a defect with a known fix. `error_detail` is the service's own `{ code, message }` and `operation_class_mismatch` is `{ supplied, catalogue }` from a fixed vocabulary; they are cleaned by the same replacer for uniformity.

### D4. The old "older columns are bound as posted" test is reversed

`audit-repository.test.ts` pinned, with a fake pool, that `resolution_request_id`, `operation`, `target_service`, `outcome` and `downstream_id` reached the driver untouched, citing the #237 design as the reason. That was a scope note, so the test now pins the opposite (each NUL replaced), and the real-Postgres block shows why.

### D5. Failure mode and rollback

The failure closed is a fail-open write silently dropping the row. A residual, as for resolutions: two keys of one object that differ only by the replaced characters collapse to one (the later wins). A cut identifier makes an audit filter by the full over-long value match nothing; it matches the stored prefix. Rollback restores the lost-row behaviour; no data migration, existing rows are untouched.

### D6. Human design gate

No gate item applies: no breaking contract (only a value that could not be stored, or that fails the index, changes, and the REST shapes and the caller's result do not), no security-model change, no ownership boundary, no dependency, no migration, no superseded decision (`audit-accepted-dispatch-overrides` D2 left these columns out of its scope and is not contradicted).
