## 1. Verify the code and tests say what the delta says

- [x] 1.1 Read `src/tools/intent-reasoning-summary.ts` (`SPECIFICATION_AUTHORING_OPERATIONS` holds `replaceDraft`) and run `npx vitest run tests/unit/tools/intent-resolution-reasoning-status.test.ts tests/unit/tools/intent-resolution-replace-draft-spec-body.test.ts`

## 2. Specs

- [x] 2.1 Delta (MODIFIED) in `specs/resolution-reasoning-summary/spec.md` for the seven requirements
- [x] 2.2 Sync the delta to `openspec/specs/resolution-reasoning-summary/spec.md`; `openspec validate name-replacedraft-in-reasoning-summary-spec --strict`
- [x] 2.3 Add `changelog.d/name-replacedraft-in-reasoning-summary-spec.doc.md`
