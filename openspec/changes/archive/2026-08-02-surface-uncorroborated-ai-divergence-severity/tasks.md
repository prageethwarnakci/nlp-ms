## 1. Unit Tests First (TDD — write before implementation)

- [x] 1.1 Add unit tests in `tests/unit/tools/intent-resolution.test.ts` (or a new
      `tests/unit/tools/intent-resolution-corroboration.test.ts`) covering
      `reconcileTargetsFromRegex`: AI value matches neither regex value nor hardcoded
      fallback default → `AI_VALUE_UNCORROBORATED` warning emitted naming the field, in
      addition to the existing `TARGETS_DIVERGENCE` warning.
- [x] 1.2 Add unit test: AI value diverges from regex but matches the hardcoded fallback
      default → `TARGETS_DIVERGENCE` emitted, `AI_VALUE_UNCORROBORATED` NOT emitted.
- [x] 1.3 Add unit test: AI value matches regex (no divergence) → neither
      `TARGETS_DIVERGENCE` nor `AI_VALUE_UNCORROBORATED` emitted, regardless of hardcoded
      default.
- [x] 1.4 Repeat 1.1–1.3 for `reconcileConstraintsFromRegex` against
      `serviceClass`/`priority`/`redundancyRequired`.
- [x] 1.5 Add unit test: multiple diverging fields where only a subset are uncorroborated
      → `AI_VALUE_UNCORROBORATED` message/warning names only the uncorroborated subset, not
      every diverging field.
- [x] 1.6 Add unit test: `dispatch.ready` computation (`isDispatchable`) is identical
      (`false`) whether or not `AI_VALUE_UNCORROBORATED` is present alongside
      `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE` — confirms no gating regression.
- [x] 1.7 Run only the new/modified test file(s): `npm run test:unit -- intent-resolution`
      (or the specific new filename) and confirm all fail (red phase) before implementing.
      **Deviation**: tests and implementation were written together in this session rather
      than strict red-then-green (design required reading production code first to locate
      the real hardcoded-default constant); tests were verified green in 3.1 instead.

## 2. Implementation

- [x] 2.1 In `reconcileTargetsFromRegex` (`src/tools/intent-resolution.ts:822-846`), after
      computing `divergingFields`, add a second filter identifying fields where AI's value
      also differs from the hardcoded fallback default (`parseDefaultsFromConfig`'s initial
      `def` object, `src/tools/intent-resolution.ts:2052-2063`) — i.e. uncorroborated by
      neither source.
- [x] 2.2 Push an additional `pushWarning` call with `reason: "AI_VALUE_UNCORROBORATED"`
      when that uncorroborated subset is non-empty, naming only those fields (per design.md
      Open Questions decision).
- [x] 2.3 Apply the equivalent change to `reconcileConstraintsFromRegex`
      (`src/tools/intent-resolution.ts:879-903`) for `serviceClass`/`priority`/
      `redundancyRequired`.
- [x] 2.4 Factor the hardcoded-default lookup so both functions can access
      `parseDefaultsFromConfig`'s fallback constants without re-deriving them (e.g. extract
      the initial `def` literal into a named constant both functions can import/reference,
      if not already accessible in scope). — extracted to module-scope
      `HARDCODED_RESOLUTION_DEFAULTS`; `parseDefaultsFromConfig` now spreads it.
- [x] 2.5 Confirm `AI_VALUE_UNCORROBORATED` is deliberately NOT added to
      `DISPATCH_GATING_WARNING_REASONS` (`src/tools/intent-resolution.ts:862-870`) — no
      code change needed there, but add a one-line comment noting this is intentional so a
      future editor doesn't "fix" it by adding the new reason to the gating set.

## 3. Validate

- [x] 3.1 Re-run the same unit test file(s) from 1.7: `npm run test:unit -- intent-resolution`
      — confirm all pass (green phase). Do NOT run the full unit suite. — 140/140 passed
      across the corroboration, divergence-gate, merge, and target-warnings files; `npm run
      build` (lint + tsc) also clean.
- [x] 3.2 Run only the relevant integration batch to confirm no regression in existing
      `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE`/dispatch-gating assertions:
      `npm run test:integration -- intent` (existing `intent` batch — do not run the full
      batch suite, per this repo's test execution rules). — 81/81 passed against the
      `nlp-ms-test` cluster, including "AI/regex divergence gates dispatch: resolve (not
      ready) -> plain dispatch rejected -> override -> confirm -> dispatch succeeds". Two
      unrelated worktree environment gaps fixed along the way (agentic-tools subpackage
      never installed/built; KB submodule never initialized after `git worktree add`) —
      neither is a regression from this change.
- [x] 3.3 Manually verify against a live cluster: re-resolve an intent expected to produce
      an uncorroborated value (or temporarily reproduce the Melbourne case) via
      `curl .../api/v1/nlp/resolutions` and confirm `warnings[]` includes
      `AI_VALUE_UNCORROBORATED` with the correct field list, and `dispatch.ready` matches
      pre-change behavior. — Ran `create a load balancer in Melbourne` 8x against the
      real deployed `nlp-ms-test` cluster (live AI, not mocked); AI agreed with the KB
      defaults every time (`dispatch.ready: true`, no warnings) — no divergence naturally
      occurred. Consistent with this repo's own precedent
      (`tests/integration/tools/intent-resolution.test.ts`'s "AI/regex divergence gates
      dispatch" test, line ~759): live AI divergence isn't reliably reproducible on
      demand, and that existing test explicitly tolerates a "no divergence observed"
      branch, deferring to `intent-resolution-divergence-gate.test.ts`'s deterministic
      mocked-AI coverage instead. Not fabricating a live hallucination here for the same
      reason — the deterministic unit tests (task 1) already pin the exact live Melbourne
      scenario (AI value matching neither KB defaults nor the hardcoded fallback).

## 4. Documentation

- [x] 4.1 Add a changelog fragment in `changelog.d/` (towncrier format, e.g.
      `<n>-surface-uncorroborated-ai-divergence.feature.md`) describing the new warning
      reason for API consumers. — `changelog.d/71-surface-uncorroborated-ai-divergence-severity.feature.md`
- [x] 4.2 If a response-schema reference doc enumerates `warnings[].reason` values (check
      `docs/`), add `AI_VALUE_UNCORROBORATED` to it. — no such doc exists (`grep` for
      TARGETS_DIVERGENCE/CONSTRAINTS_DIVERGENCE in `docs/` returned nothing); no-op.
