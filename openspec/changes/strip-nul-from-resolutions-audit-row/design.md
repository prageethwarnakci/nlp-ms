## Context

`buildResolutionAuditData` maps a result to the `resolutions` row and `insertResolution` binds it. `bound-audit-row-ai-columns` (#484) bounded the six identifier columns' length; the review of #508 (CR-001) found that a NUL in an AI-written value loses the row (issue #509). Postgres rejects NUL in TEXT and in JSONB, and the write is fail-open.

## Goals / Non-Goals

**Goals:**
- A NUL in any value of the row cannot lose the row, in a text column or a JSON column.
- Catalogue values, and every value without a NUL, are stored exactly as before.

**Non-Goals:**
- The `dispatches` table beyond what `audit-accepted-dispatch-overrides` already covers.
- The result returned to the caller, the mapper's output, any length bound, a migration.

## Decisions

### D1. Clean in `insertResolution`, not in the mapper

One place covers every column and every caller of the insert (`writeResolution` and the guarded `auditResolution`), including `human_expression`, `request_id` and `session_id`, which the mapper copies as given. Cleaning in the mapper would have to repeat per column and per JSON path, and a later column added to the mapper would silently miss it. The mapper stays pure and its tests unchanged. Alternative rejected: the mapper only, as `boundAiText` does for the six identifier columns; it covers only those, not `constraints` or `request_body`, which hold the same value.

### D2. Replace with U+FFFD, not strip or refuse

The dispatch columns already store a NUL as U+FFFD (`toTextParam`), so the audit trail has one rule for a NUL. Replacement keeps visible in the stored value that something odd was posted, which stripping would hide. Refusing the row would lose the audit, which is the failure being closed.

### D3. JSON: clean the values, not the serialised text

`JSON.stringify` writes a NUL as the six characters `\u0000`, which JSONB rejects. A text replace of that escape cannot tell it from an escaped backslash followed by `u0000` (a legitimate value that spells those characters), so the clean runs inside `JSON.stringify` through a replacer: it replaces NUL in each string value, and rebuilds an object whose key holds a NUL with the key cleaned (a replacer sees values, not keys). A value without a NUL serialises as before, byte for byte.

### D4. Failure mode and rollback

The failure closed is a fail-open write that silently drops the row. A residual: two keys of one object that differ only by a NUL collapse to one key after the replacement (the later wins); accepted, the value was malformed. Rollback restores the lost-row behaviour; no data migration, existing rows are untouched.

### D5. Human design gate

No gate item applies: no breaking contract (only a value that held a NUL changes, and it could not be stored before), no security-model change, no ownership boundary, no dependency, no migration, no superseded decision.
