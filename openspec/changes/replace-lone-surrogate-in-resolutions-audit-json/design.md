## Context

`strip-nul-from-resolutions-audit-row` (#509) made `insertResolution` clean each NUL in a text value and in a JSON string value or key. Its review (CR-001) found the same hazard for a lone surrogate in a JSON value (issue #528). Confirmed on Postgres by the test control: `JSON.stringify({ a: '\uD83D' })` gives `{"a":"\ud83d"}`, and JSONB rejects it with "invalid input syntax for type json". The write is fail-open, so the row is lost.

## Goals / Non-Goals

**Goals:**
- A lone surrogate in any JSON string value or key of the row cannot lose the row.
- A valid surrogate pair, and every value without a NUL or a lone surrogate, is stored exactly as before.

**Non-Goals:**
- The text columns (the driver already stores a lone surrogate there as U+FFFD, which the test control shows).
- The `dispatches` table (#529), the mapper's output, the result returned to the caller, any length bound, a migration.

## Decisions

### D1. Extend the existing JSON replacer, same place and same replacement as the NUL clean

The replacer in `toResolutionJsonbParam` already visits every string value and every object with a key to clean; it now also replaces a lone surrogate. U+FFFD is what the database stores for the same value in a text column and what the NUL clean uses, so the audit trail has one rule for a value a database cannot store. Alternative rejected: `String.prototype.toWellFormed`, which does the same thing but is not in the project's `lib` (ES2022) typings and would need a cast.

### D2. A regular expression over code units, not the `u` flag

`/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g` without the `u` flag reads UTF-16 code units, so it matches a high surrogate not followed by a low one and a low one not preceded by a high one; a valid pair matches neither. With the `u` flag a surrogate pair is one code point and a lone surrogate could not be matched this way.

### D3. The object-key test compares the cleaned key with the key

The replacer rebuilds an object only when a key changes (`jsonSafe(key) !== key`), so an object whose keys are all clean is returned as is and serialises byte for byte as before.

### D4. Failure mode and rollback

The failure closed is a fail-open write that silently drops the row. A residual, as for the NUL clean: two keys of one object that differ only by the replaced characters collapse to one key (the later wins); accepted, the value was malformed. Rollback restores the lost-row behaviour; no data migration, existing rows are untouched.

### D5. Human design gate

No gate item applies: no breaking contract (only a value that held a lone surrogate changes, and it could not be stored before), no security-model change, no ownership boundary, no dependency, no migration, no superseded decision.
