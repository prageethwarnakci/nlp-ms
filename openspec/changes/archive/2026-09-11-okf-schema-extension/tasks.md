## 1. Schema and validator (unit tests first, per this repo's TDD mandate)

- [x] 1.1 Write unit tests in `tests/unit/scripts/validate-kb-frontmatter.test.ts` (extend the
      existing suite from PR #110) covering every scenario in
      `specs/okf-frontmatter-schema/spec.md`: missing/invalid/valid `scope`; `service`
      required-for-`intent-resolution-config`-only (present/missing/valid on that type, absent-ok on
      other types); `trust-level` default-to-`authoritative` and invalid-value rejection;
      `lifecycle-state` default-to-`active` and invalid-value rejection; `constraints` optional,
      valid-numeric-accepted, non-numeric/negative-rejected; `okf-version` optional,
      shape-validated. Run `npm run test:unit -- validate-kb-frontmatter` and confirm all new tests
      fail (RED) before any implementation.
- [x] 1.2 Extend `Frontmatter` in `src/core/frontmatter.ts` with `scope`, `service`, `trust-level`,
      `lifecycle-state`, `constraints`, `okf-version` per design.md's field table. Verify: `tsc`
      compiles with no type errors.
- [x] 1.3 Extract `validateFrontmatter(frontmatter: Frontmatter): string[]` out of
      `scripts/validate-kb-frontmatter.ts`'s `validateFile()` (design.md Decision 2), implementing
      the requiredness/default/enum rules from the field table, keeping `validateFile()`'s
      file-path-based link checks unchanged. Re-run `npm run test:unit -- validate-kb-frontmatter`
      and confirm the 1.1 tests now pass (GREEN).

## 2. Ingestion-time validation (integration test first)

- [x] 2.1 Write an integration test in `tests/integration/tools/manage-knowledge.test.ts` (extend the
      suite from PR #110) covering both spec scenarios for "Frontmatter validation runs at ingestion
      time": a fully valid document ingests successfully, and a document with an invalid `scope`
      value is rejected without writing new chunks and without disturbing a URI's previously ingested
      valid chunks. Run `npm run test:integration -- manage-knowledge` and confirm the new cases fail
      (RED).
- [x] 2.2 Wire `validateFrontmatter()` into `ingestKnowledgeDocument()`
      (`src/core/knowledge-ingestion.ts`), called on the object returned by `splitFrontmatter()`
      before any chunk write, rejecting ingestion on any validation error. Re-run
      `npm run test:integration -- manage-knowledge` and confirm the 2.1 cases now pass (GREEN).

## 3. Backfill existing nlp-kb content

- [x] 3.1 Add `scope: internal` to every `examples/knowledgebase/im/baseline/nlp-kb/**/*.md`
      document's frontmatter. Verify: `npm run validate:kb-frontmatter` passes with zero
      missing-scope errors.
- [x] 3.2 Add `service: [<normalized service type>]` to every
      `examples/knowledgebase/im/baseline/nlp-kb/*/resolution-config.md` file, using the normalized
      value already present in that file's `serviceTypes` JSON block. Verify:
      `npm run validate:kb-frontmatter` passes with zero missing-service errors.

## 4. Documentation

- [x] 4.1 Update `nlp-kb-README.md` (`examples/knowledgebase/im/baseline/nlp-kb/README.md`)'s
      frontmatter field table to document `scope`, `service`, `trust-level`, `lifecycle-state`,
      `constraints`, and `okf-version`, including requiredness and defaults from design.md. Verify:
      table renders correctly and matches the validator's actual enforced rules.
- [x] 4.2 Add a changelog fragment (`changelog.d/<slug>.feature.md`, towncrier naming per
      `CLAUDE.md`) describing the extended OKF schema and ingestion-time validation.

## 5. Full-change verification

- [x] 5.1 Run `npm run test:unit -- validate-kb-frontmatter` and `npm run test:unit -- frontmatter`
      and `npm run test:integration -- manage-knowledge` together (targeted patterns only, not the
      full suite) and confirm all pass.
- [x] 5.2 Run `npm run validate:kb-frontmatter` against the full backfilled `nlp-kb` tree and confirm
      zero errors.
