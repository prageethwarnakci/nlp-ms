## 1. Test first (RED)

- [x] 1.1 `tests/unit/db/audit-repository.test.ts`: real Postgres (testcontainers): a control that Postgres rejects a lone surrogate in JSONB and stores one in TEXT as U+FFFD; the row written through `buildResolutionAuditData`; one case per JSON column; runs of surrogates beside a valid pair; a valid pair and a literal backslash-ud83d text unchanged; the input not mutated; confirm RED with `npx vitest run tests/unit/db/audit-repository.test.ts -t 528`

## 2. Implementation

- [x] 2.1 `src/db/audit-repository.ts`: the JSON replacer of `insertResolution` replaces each lone surrogate in a string value or key with U+FFFD
- [x] 2.2 Confirm GREEN with the same scoped command plus `tests/unit/tools/intent-resolution-audit-mapping.test.ts`; `npx tsc --noEmit`, `npx eslint src/db/audit-repository.ts`, `npm run typecheck:tests`

## 3. Specs, docs, changelog

- [x] 3.1 Sync the delta to `openspec/specs/bounded-ai-text/spec.md`; `openspec validate replace-lone-surrogate-in-resolutions-audit-json --strict`
- [x] 3.2 `docs/nlp-dev-cluster-commands.md`: the NUL paragraph of the `resolutions` audit section
- [x] 3.3 Add `changelog.d/replace-lone-surrogate-in-resolutions-audit-json.bugfix.md`

## 4. Verification

- [x] 4.1 List integration tests that read these audit columns for a tester (none edited here)
