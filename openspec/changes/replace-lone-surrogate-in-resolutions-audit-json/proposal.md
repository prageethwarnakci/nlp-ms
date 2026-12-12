## Why

A lone UTF-16 surrogate (an unpaired half of a surrogate pair, U+D800 to U+DFFF) in a JSON value of the `resolutions` audit row loses the whole row (issue #528, found in the #524 review, CR-001; the NUL half of it was #509). `JSON.stringify` writes a lone surrogate as the escape `\udXXX`, which Postgres rejects in a `JSONB` parameter ("invalid input syntax for type json"), and `writeResolution` is fail-open, so the insert error is swallowed and the row is gone; three such failures in a row open the circuit breaker the audit writes share. The same value in a `TEXT` column is not a problem: the driver encodes it as UTF-8 and Postgres stores U+FFFD. Whether a model can produce a lone surrogate here is not established (a value cut at a UTF-16 boundary or a caller's text can carry one); the row is lost if one does.

## What Changes

- `insertResolution` (`src/db/audit-repository.ts`), in the JSON replacer that already replaces a NUL, also replaces each lone surrogate in a JSON string value or an object key with U+FFFD. A valid surrogate pair (an emoji) is kept as written.
- A value without a NUL or a lone surrogate serialises exactly as before, so a catalogue value is unchanged. The mapper `buildResolutionAuditData` stays pure and unchanged, and the result the caller receives is unchanged.
- The text columns are not changed (the database already stores U+FFFD there), and neither are the `dispatches` table's JSON columns (issue #529).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `bounded-ai-text`: the requirement "A NUL in a value of the audit row does not lose the row" also covers a lone surrogate in a JSON column (the requirement keeps its name).

## Impact

- Code: `src/db/audit-repository.ts` (the JSON clean in `toResolutionJsonbParam` and two small helpers).
- Tests: `tests/unit/db/audit-repository.test.ts` (real Postgres, testcontainers: a control that Postgres rejects a lone surrogate in JSONB and stores one in TEXT as U+FFFD, the row written through the mapper, one case per JSON column, runs of surrogates next to a valid pair, a valid pair untouched, the input not mutated).
- Docs: `docs/nlp-dev-cluster-commands.md` (the audit resolutions paragraph); the main spec synced in the same PR.
- MCP tool schemas, REST paths and shapes, the migration and the table: unchanged. No migration; reverting the PR restores the lost-row behaviour.
- Known limitation: the `dispatches` JSON columns hold downstream and error values that can carry a lone surrogate (or a NUL) too; not changed here (#529).
