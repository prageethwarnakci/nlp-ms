## Why

A NUL character (U+0000) in any value the `resolutions` audit row stores loses the whole row (GitHub issue #509, found in the #508 review, CR-001). Postgres rejects a NUL in a `TEXT` parameter ("invalid byte sequence for encoding \"UTF8\": 0x00") and in a `JSONB` one ("\u0000 cannot be converted to text"), and `writeResolution` is fail-open, so the insert error is swallowed and the row is gone; three such failures in a row open the circuit breaker the audit writes share. The values are AI-written (`constraints`, `request_body`, `warnings`, the identifier columns) or the caller's text (`human_expression`), and `buildResolutionAuditData` copies the same AI value into a text column and into the `constraints` JSON column, so cleaning only the text columns would not save the row. `insertDispatch` already handles this for `target_id` and `request_path` (`toTextParam`, change `audit-accepted-dispatch-overrides`); `insertResolution` did not. Whether a model can produce a NUL here is not established; the row is lost if one does.

## What Changes

- `insertResolution` (`src/db/audit-repository.ts`), the one place the row is written, stores each NUL in a text value as U+FFFD (the replacement the dispatch columns use, so the stored value shows that something odd was seen) and in a JSON value, in every string and every object key, as U+FFFD too. The columns covered are every text and JSON column the row binds from the mapper: `request_id`, `session_id`, `human_expression`, `domain_key`, `spec_id`, `spec_key`, `location_id`, `operation_service`, `operation_name`, `operation_class`, `resolution_path`, `entity_confidence`, `constraints`, `targets`, `request_body`, `warnings`, `errors`.
- A value without a NUL is stored exactly as before, so a catalogue value is unchanged. The mapper `buildResolutionAuditData` stays pure and unchanged, and the result the caller receives is unchanged.
- The `dispatches` table's JSON columns (`downstream_response`, `error_detail`, `operation_class_mismatch`) and its older text columns are not changed here.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `bounded-ai-text`: a new requirement, "A NUL in a value of the audit row does not lose the row".

## Impact

- Code: `src/db/audit-repository.ts` (`insertResolution` and three small helpers).
- Tests: `tests/unit/db/audit-repository.test.ts` (real Postgres, testcontainers: a control that Postgres rejects a NUL in TEXT and JSONB, the row written through the mapper, one case per column, a clean value untouched, the input not mutated).
- Docs: `docs/nlp-dev-cluster-commands.md` (the audit resolutions paragraph); the main spec synced in the same PR.
- MCP tool schemas, REST paths and shapes, the migration and the table: unchanged. No migration; reverting the PR restores the lost-row behaviour.
- Known limitation: the `dispatches` JSON columns hold downstream and error values that can carry a NUL too; not changed here.
