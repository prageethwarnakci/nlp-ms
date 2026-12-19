## 1. Test first (RED)

- [x] 1.1 `tests/unit/db/audit-repository.test.ts`: real Postgres (testcontainers): a control that Postgres rejects a NUL in TEXT and in JSONB; the row written through `buildResolutionAuditData` with a NUL in a text column and in the JSON columns; one case per text and JSON column; a value without a NUL (including a literal backslash-u0000 text) unchanged; the input not mutated; confirm RED with `npx vitest run tests/unit/db/audit-repository.test.ts -t 509`

## 2. Implementation

- [x] 2.1 `src/db/audit-repository.ts`: `insertResolution` cleans each bound text value and each JSON value of NUL (U+FFFD)
- [x] 2.2 Confirm GREEN with the same scoped command; `npx tsc --noEmit`, `npm run lint`, `npm run typecheck:tests`

## 3. Specs, docs, changelog

- [x] 3.1 Sync the delta to `openspec/specs/bounded-ai-text/spec.md`; `openspec validate strip-nul-from-resolutions-audit-row --strict`
- [x] 3.2 `docs/nlp-dev-cluster-commands.md`: next to the `resolutions` audit column paragraph
- [x] 3.3 Add `changelog.d/strip-nul-from-resolutions-audit-row.bugfix.md`

## 4. Verification

- [x] 4.1 List integration tests that read these audit columns for a tester (none edited here)
