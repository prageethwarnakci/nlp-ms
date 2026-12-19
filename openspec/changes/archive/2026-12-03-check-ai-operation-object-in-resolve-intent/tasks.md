## 1. Observe (read-only, before any production edit)

- [x] 1.1 Find where the AI's top-level `operation` enters the result and every reader of each field. Status: done (`HEAD
  de29b4cf`): ingress `validateAIResolvedResult` (`intent-resolution.ts:638-645`); readers in `design.md` Context.
- [x] 1.2 Probe each field through the real handler on the unmodified code (throwaway file), on the three paths that keep the AI's
  operation and the both-resolved same-operation path, reading every sink, the output schema and `dispatchIntent` with
  `override: true, dryRun: true`. Status: done; every issue item reproduced, plus `operationClass`, the target request path, extra
  keys and the existing fallback's hold release. Table in `design.md`.

## 2. Tests first (red)

- [x] 2.1 Move `expectSchemaValid` and a sink check into `tests/unit/tools/helpers/operation-candidates-harness.ts`; the #269 test
  file imports them, its cases unchanged and passing. Status: done; 36 of 36 pass after the move, and #259's file 18 of 18.
- [x] 2.2 `tests/unit/tools/intent-resolution-operation-object-shape.test.ts` (handler-level): each schema item on the three paths;
  each text item against every sink; target ids under `override: true, dryRun: true`; the divergence hold for a missing
  confidence and a non-catalogued name; the incomplete-operation warning; the honest answer unchanged with no log line.
  Status: done, 96 tests.
- [x] 2.3 `tests/unit/tools/operation-object-check.test.ts` (helper-level): identity, each rule and outcome, the id shape at its
  edges, `defined` neither forged nor lost, the deterministic classifier's objects unchanged, totality over hostile values.
  Status: done, 121 tests.
- [x] 2.4 Run each new file alone on the unmodified code; record red and green counts. Status: done. Handler file: 82 of 96
  failed, each on an assertion of the expected value (a schema-issue list that should be empty, a field that should be
  `unknown`, `0` or absent, a canary in a log line); 14 passed: the positive controls (the prompt's shape on the three paths,
  well-shaped ids, the agreeing answer) and the hold guards that must hold before and after (a missing confidence refused an
  override; a missing confidence or unknown service on the both-resolved path held). Helper file: 120 of 120 failed
  (`checkAiOperationObject is not a function`); one row was added after the fix (a class named `toString`), for mutation M8.

## 3. Fix

- [x] 3.1 `src/tools/operation-classifier.ts`: `checkAiOperationObject` and `operationObjectTypes`. Status: done.
- [x] 3.2 `src/tools/intent-resolution.ts`: the import, the `:644` log payload, and one call between the three-field check and
  #269's block. Nothing else. Status: done; three hunks: the import (`:28`), the warning (`:644-645`) and the new block
  (`:649-661`).
- [x] 3.3 Both new unit files pass; mutation-check each rule. Status: done: 96 of 96 and 121 of 121. 21 mutants, each run
  against both files, all killed: confidence not replaced, defaulted to 0.5, non-finite allowed; service not replaced, always
  `ic-ms`; a non-catalogued name kept; class replaced by the catalogue's class, class looked up with `in`; reason rewritten by
  the bound, reason cut by length only; confidenceReason unbounded; target shape unchecked, length unchecked, `/` allowed,
  leading `.` allowed, extra keys kept; object extra keys kept; identity lost; the warning logging the object again; the check
  not called; and the issue's own proposal, treating a broken `confidence`/`service`/name as absent (28 handler tests fail).

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 One added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`: an AI answer whose operation differs from the
  deterministic one, with a missing confidence, an unknown service, a credential-shaped reason, a path-shaped target id and an
  extra key. Asserts the AI path ran, the service's values are returned with the AI's operation name, dispatch is withheld, and
  the canary is nowhere in the response. Status: written; lint clean, `typecheck:tests` at its baseline,
  `tests/unit/ci/ai-stub-runner-wiring.test.ts` 63 of 63. Not run here (no cluster, by the owner's instruction); first real run
  is CI.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: the operation object check, after the candidate-shape paragraph.
- [x] 5.2 Changelog fragment `changelog.d/check-ai-operation-object-in-resolve-intent.bugfix.md`.

## 6. Verify

- [x] 6.1 Each file alone: the two new files, the #269 and #259 files, and the files that touch the same code. `npm run build`,
  `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate check-ai-operation-object-in-resolve-intent --strict`.
  Status: done. 39 related files each alone, before and after, identical and all passing (the #269 and #259 files, ai-text
  bounds, warning sanitization, fail-closed and AI-only gates, AI-only hold match, output schema, field stripping, merge,
  deterministic-partial, reasoning-status, dispatch override and override audit, target warnings, AI field trust, AI guidance
  bound, corroboration, divergence gate, audit mapping, fallback, operation-candidates strip, ambiguity guidance precedence,
  interpreted guidance, service-owned warning reasons, spec activation, submit override, read/delete skip, location gate rescue,
  dispatch class trust, signed-body round trip, operation classifier, `safe-error-text`); the other 22 `intent-resolution-*`,
  `dispatch-*` and `operation-*` files each alone, all passing (`intent-resolution-shorthand-phrasing` is skipped by its own
  configuration). Build and lint clean, `typecheck:tests` 78 (the baseline), the change validates.
