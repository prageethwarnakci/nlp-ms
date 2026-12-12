## 1. Tests first (RED)

- [x] 1.1 `tests/unit/db/audit-repository.test.ts`: real Postgres (testcontainers): a control that Postgres rejects a NUL in a `dispatches` TEXT and JSONB column and a lone surrogate in JSONB; every text column with a NUL; every JSON column with a NUL and with a lone surrogate (value and key); the row through the mapper; a valid pair and a clean value unchanged; the three indexed columns at 3000 incompressible characters (row lands cut; unbounded control loses it); the fake-pool test reversed to bind every text column cleaned. The mapper is extracted verbatim first, so the failures are the missing clean and bound; confirm RED with `npx vitest run tests/unit/db/audit-repository.test.ts tests/unit/tools/dispatch-intent-audit-row-bounds.test.ts -t "529|binds the cleaned"`
- [x] 1.2 `tests/unit/tools/dispatch-intent-audit-row-bounds.test.ts`: the mapper: real values unchanged, a 5000-character value cut to 128, a prefix and not a rewrite, the response body whole, null and non-string

## 2. Implementation

- [x] 2.1 `src/db/audit-repository.ts`: `insertDispatch` binds every text and JSON parameter through the shared `toTextParam` and `toJsonbParam`
- [x] 2.2 `src/tools/dispatch-intent.ts`: `buildDispatchAuditData` extracted; `recordedIdentifier` for the three columns
- [x] 2.3 Confirm GREEN with the same command; `npx tsc --noEmit`, `npx eslint` on the two files, `npm run typecheck:tests`; the dispatch-intent and audit unit files as a regression check

## 3. Specs, docs, changelog

- [x] 3.1 Sync the delta to `openspec/specs/bounded-ai-text/spec.md`; `openspec validate clean-dispatches-audit-row-values --strict`
- [x] 3.2 `docs/nlp-dev-cluster-commands.md`: the dispatches audit section
- [x] 3.3 Add `changelog.d/clean-and-bound-dispatches-audit-row-values.bugfix.md`

## 4. Verification

- [x] 4.1 List integration tests that read these audit columns for a tester (none edited here)
