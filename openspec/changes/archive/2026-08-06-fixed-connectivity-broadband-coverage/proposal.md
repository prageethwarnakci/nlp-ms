## Why

The fixed-connectivity domain was silently excluded from
`tests/integration/tools/intent-resolution.test.ts`'s KB ingestion —
`ingestKbData()` only listed `surgical-slice`, `load-balancer`, and
`ran-energy`, so this domain's KB docs were never exercised by the suite.
That blind spot let `fixed-connectivity/spec-identity-catalogue.md`'s Query
Patterns ship without covering the bare word "broadband" (only "fiber
broadband"), so `SpecCatalogueResolver.findByAlias` couldn't match an intent
like "provision broadband in Sydney" via regex. AI still resolved
confidently to `ispec-fc-001`, but without regex corroboration this
surfaced a `REGEX_PATH_FAILED` warning (reason `SPEC_NOT_FOUND`) and, as a
side effect, `entityConfidence.locationStatus` never reached `'grounded'`
(regex never got far enough to verify the location), producing a
`LOCATION_NOT_GROUNDED` warning too. The KB-content fix (bare "broadband"
alias) was proposed as `im` PR #78 and, per an audit finding on this
change (see Impact), merged into `im`'s `main` at commit `eb38407` rather
than pinned to the unmerged feature-branch commit this change originally
pointed at; nlp-ms itself has no test proving the fix holds or guarding
this domain against future regressions.

## What Changes

- Bump `examples/knowledgebase/im` submodule pointer to `eb38407` (`im`'s
  `main` tip, which includes the merged bare "broadband" alias fix).
- Add `fixed-connectivity` to the domains list ingested by `ingestKbData()`
  in `tests/integration/tools/intent-resolution.test.ts` — previously only
  `surgical-slice`, `load-balancer`, `ran-energy` were ingested, so this
  domain's KB docs were never exercised by this suite at all.
- Add a new integration test asserting `"provision broadband in Sydney"`
  resolves to `ispec-fc-001` with `entityConfidence.locationStatus ===
  'grounded'` and no `REGEX_PATH_FAILED`/`LOCATION_NOT_GROUNDED` warnings.

## Capabilities

### New Capabilities
- `fixed-connectivity-domain-test-coverage`: the fixed-connectivity KB
  domain's spec-identity-catalogue aliases (including the bare "broadband"
  alias) are ingested and exercised by the intent-resolution integration
  suite, so a future regression in alias corroboration surfaces as a
  failing test rather than silently as `REGEX_PATH_FAILED`/
  `LOCATION_NOT_GROUNDED` warnings in production.

### Modified Capabilities
(none — no nlp-ms source code changes; production resolution behavior is
unchanged, only test coverage and the KB submodule pointer move)

## Impact

- `tests/integration/tools/intent-resolution.test.ts`: +1 domain ingested
  (`fixed-connectivity`), +1 new test.
- `examples/knowledgebase/im` submodule bumped `a79aa7f9` → `eb38407`
  (`im`'s `main` tip post PR #78 merge). An earlier draft of this change
  pinned the unmerged feature-branch commit `d771ffc3` directly; an audit
  finding flagged that pin as unreviewed and only reachable from `im`'s
  feature branch, not `main` — resolved by merging `im` PR #78 and
  re-pinning to the resulting `main` commit.
- No `src/` changes, no schema/API changes.
- Run scope: `npm run test:integration -- intent-resolution` per this
  repo's TDD/testing rules (targeted run only, not the full batch).
