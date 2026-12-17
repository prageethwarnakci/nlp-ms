## Context

#449 (merged as #485) bounded `spec_id` with `boundedSpecId` (`boundAiText(value, MAX_AI_IDENTIFIER_LENGTH)`, the normalising form) and shared it with the `AI resolution succeeded` log line. Its requirement is "The specification id in the audit row is bounded the same way" in `bounded-ai-text`. This change applies the same rule to the remaining AI-reachable text columns of `buildResolutionAuditData`.

## Goals / Non-Goals

**Goals:**
- No AI-written identifier column of the `resolutions` row can lose the row (btree limit) or store a long, multi-line or credential-bearing string.
- A catalogue value is stored unchanged, so filters keep matching.

**Non-Goals:**
- The `constraints`, `targets`, `request_body`, `warnings` and `errors` JSONB columns.
- The `dispatches` table, `human_expression`, and the result returned to the caller.
- A migration (the columns stay `TEXT`).

## Decisions

### D1. Same rule as spec_id, one helper for all six columns

`boundedAuditIdentifier(value)` returns `null` for `undefined`/`null`, else `boundAiText(value, MAX_AI_IDENTIFIER_LENGTH)`. Why the normalising form and not `{ normalize: false }`: these are filter or join values (`domain_key = $n`, `operation_name = $n`) but the service never reads authority back from the row, and `normalize: false` would leave newlines and credentials in. A catalogue value is a single short token, which the normalising form returns unchanged. The 64-character bound is the identifier bound already used for the log and `spec_id`; the catalogue values (`AU-NSW-SYD-HOSP-001`, service type names, operation names) are well under it.

### D2. All six columns, including `domain_key`

The issue lists `spec_key`, `location_id`, `operation_service`, `operation_name`, `operation_class`; its amendment (CR-001 of the #485 review) adds `domain_key`, shown to reach the row at 3,000 characters and to fail the insert. The amendment notes a long AI operation came back as a 7-character `operation_name`, so the operation columns may not be reachable with a long value on every path. The helper costs nothing there, so all six are bounded rather than depending on that reachability.

### D3. What stays "as written"

An empty string stays an empty string (a resolved answer may carry an empty `locationId`, see the placeholder handling in `intent-resolution.ts`). A value the rule rewrites (over 64 characters, with a newline, a credential shape, inner whitespace runs, a leading or trailing space) was never a catalogue value; a cut one ends in the visible `...(truncated)` marker, which is not proof of a cut (a value can be written with that ending), but no catalogue value contains `.` or `(`. An audit filter matches the stored (cut) value, not the full text. A location phrase the regex path passes through as `locationId` with a double space is stored with one space, in the row only.

### D4. Failure mode and rollback

The failure being closed is a fail-open write that silently drops the audit row. After the change no column of these six can exceed the index limit (at most 64 characters). Rollback restores the old copy; no data migration, existing rows are untouched.

### D5. Human design gate

No gate item applies: no breaking contract (the stored value of an over-long or unsafe AI value changes, as it did for `spec_id`; shapes do not), no security-model change, no ownership boundary, no dependency, no migration, no superseded decision.
