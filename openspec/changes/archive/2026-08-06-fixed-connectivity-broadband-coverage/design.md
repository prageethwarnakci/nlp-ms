## Context

See `proposal.md` — Why. The relevant code path: `SpecCatalogueResolver`
(`src/tools/intent-resolution.ts`) matches an intent's free text against
each domain's `spec-identity-catalogue.md` Query Patterns via
`findByAlias`. For `fixed-connectivity`, that catalogue file lists "fiber
broadband" but not the bare word "broadband"
(`examples/knowledgebase/im/baseline/nlp-kb/fixed-connectivity/spec-identity-catalogue.md:17`),
so a query containing only "broadband" fails the regex match. That fix is
purely KB content — "fix(fixed-connectivity): add bare 'broadband' alias to
spec-identity-catalogue" — merged into `im`'s `main` as `eb38407` via `im`
PR #78. No `src/` change is required here.

`tests/integration/tools/intent-resolution.test.ts`'s `ingestKbData()`
(lines ~62-77 prior to this change) hardcodes a 3-entry `domains` array
(`surgical-slice`, `load-balancer`, `ran-energy`) that is ingested before
any resolution test runs. `fixed-connectivity` (and `mobile-connectivity`,
out of scope here) exist in the submodule's KB but are absent from that
array, so no test in this file has ever exercised `fixed-connectivity`'s
resolution behavior — the alias gap above shipped without any test
catching it.

## Goals / Non-Goals

**Goals:**
- Close the ingestion gap so `fixed-connectivity`'s KB docs are part of
  this suite's baseline.
- Add a regression test pinning the specific bug (bare "broadband" alias
  failing regex corroboration) so a future KB edit that removes or narrows
  the alias fails CI instead of silently degrading to AI-only resolution.

**Non-Goals:**
- No `src/` production code changes — the fix is entirely KB content,
  already merged in the submodule.
- No coverage for `mobile-connectivity` or any other still-uningested
  domain — out of scope for this change; a future change should track
  those separately if the same gap applies.
- No change to `SpecCatalogueResolver`'s matching algorithm itself.

## Decisions

- **Pin the submodule to `im`'s `main` tip, not an unmerged feature-branch
  commit.** An earlier draft pinned `d771ffc3` directly — the fix commit on
  `im`'s `fix-fixed-connectivity-broadband-alias` branch — because it
  already contained the needed content. An audit finding on this change
  caught that this was an unreviewed, unmerged ref only reachable from that
  feature branch, not `im`'s `main`, and that the raw commit range from the
  old pin (`a79aa7f9`) also pulled in 58 unrelated commits/524 files of
  `im`'s own unrelated drift since the old pin. Resolved by merging `im`
  PR #78 (confirmed as a clean, single-line diff) and re-pinning to the
  resulting `main` commit `eb38407` instead — the unrelated drift is
  unavoidable given how far behind the old pin was, but the fix commit
  itself is now reviewed/merged upstream rather than a dangling
  feature-branch ref that could be rewritten or deleted.
- **Bump the submodule pointer rather than vendoring/patching KB content
  in-tree.** The `im` submodule is this repo's existing, established
  mechanism for KB content (see `examples/knowledgebase/im` throughout the
  existing test suite) — patching a fixture copy in-tree would create a
  second source of truth for the same alias data. Alternative considered:
  cherry-pick just the alias line into a local fixture; rejected because
  it decouples the test from the domain's real, versioned KB content and
  the submodule bump is already a one-line, already-merged change.
- **Add the new domain to the existing shared `ingestKbData()` helper
  rather than a separate ingestion step for this one test.** Every other
  domain-specific resolution test in this file relies on the same shared
  ingestion happening once in `beforeAll`; introducing a parallel ingestion
  path for just this test would diverge from that pattern for no benefit
  and risk double-ingesting the same collection.
- **One new test, not a full fixed-connectivity test suite.** The proposal
  scopes this change to closing the specific gap that let the bare-alias
  bug ship (ingestion + one regression test), not to building out full
  resolution coverage for every fixed-connectivity query pattern — that
  would be a separate, larger initiative (cf. `cr009-test-coverage-initiative`
  for how this repo scopes broader coverage work as its own change).

## Risks / Trade-offs

- **[Risk]** Adding a 4th domain to `ingestKbData()`'s ingestion loop
  increases per-run ingestion time for every test in this file, not just
  the new one. → **Mitigation**: the loop already ingests 3 domains
  sequentially with a fixed delay pattern; a 4th domain is the same
  marginal cost as the existing ones, and this file's tests already run
  under a 120000ms timeout per test that comfortably absorbs it (unchanged
  in this diff).
- **[Risk]** The new test could be flaky if AI resolution confidence for
  "broadband" varies across providers/models. → **Mitigation**: the test
  asserts on the regex-corroboration signal (`locationStatus: 'grounded'`,
  absence of `REGEX_PATH_FAILED`), not on AI's specific reasoning text, so
  it only depends on the alias match being present in the KB content —
  which is now deterministic given the merged submodule fix.

## Migration Plan

No migration needed — this is test-only plus a submodule pointer bump, no
deployed data shape, config, or public contract changes.
