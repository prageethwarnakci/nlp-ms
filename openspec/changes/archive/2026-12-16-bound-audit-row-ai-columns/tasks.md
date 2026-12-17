## 1. Unit tests first (RED)

- [x] 1.1 `tests/unit/tools/intent-resolution-audit-mapping.test.ts`: per column (`domain_key`, `spec_key`, `location_id`, `operation_service`, `operation_name`, `operation_class`): a catalogue value stored as written, an over-long value cut to at most 64 characters with the marker, a multi-line value on one line, a credential redacted, absent stays null, the other columns and the result unchanged; confirm RED with `npm run test:unit -- intent-resolution-audit-mapping`
- [x] 1.2 `tests/unit/db/audit-repository.test.ts`: real Postgres (testcontainers): an incompressible 3,000-character `location_id`, `operation_name` and `domain_key` lose the row unbounded and land through `buildResolutionAuditData`; confirm RED with `npm run test:unit -- audit-repository`

## 2. Implementation

- [x] 2.1 `src/tools/intent-resolution.ts`: `boundedAuditIdentifier` beside `boundedSpecId`; `buildResolutionAuditData` uses it for the six columns
- [x] 2.2 Confirm GREEN with the same scoped commands; `npx tsc --noEmit`, `npm run lint`, `npm run typecheck:tests`

## 3. Specs, docs, changelog

- [x] 3.1 Sync the delta to `openspec/specs/bounded-ai-text/spec.md`; `openspec validate bound-audit-row-ai-columns --strict`
- [x] 3.2 `docs/nlp-dev-cluster-commands.md`: next to the `spec_id` paragraph
- [x] 3.3 Add `changelog.d/bound-ai-identifier-columns-in-resolutions-audit-row.bugfix.md`

## 4. Verification

- [x] 4.1 List integration tests that read these audit columns for a tester (none edited here)
