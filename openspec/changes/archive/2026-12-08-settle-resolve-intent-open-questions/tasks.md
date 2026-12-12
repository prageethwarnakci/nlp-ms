## 1. Reproduce on `main` (`c6ca6fd0`)

- [x] 1.1 Probe every item through `handleResolveIntentTool` with the shared scripted-AI harness and the real deterministic path
      (throwaway, not committed); record the outcomes (`design.md`, "Reproduction").
- [x] 1.2 Item 3 through the #304 catalogue fixture (`INTENT_OPERATION_CATALOGUE`): an AI-only `getIntent` labelled in scope is
      withheld with no log line.

## 2. Tests first (RED on the unchanged code)

- [x] 2.1 Item 1, `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts`: the #294 rows split into the draft branch (the
      sentence alone, unchanged) and read/delete (the sentence plus the id request), a delete row added, the AI-guidance row
      updated, and "the id alone settles it" pinned. RED: 6.
- [x] 2.2 Items 2 and 3, `tests/unit/tools/intent-resolution-ai-field-trust.test.ts`: the carried grounding (two positive cases
      and the log line), five near misses held (different location, unverified, deterministic unresolved, no deterministic status,
      another service type); the scope log line through the handler and at the gate, and three results with no line. RED: 5
      (the near misses, the no-line cases and item 4 pass on the unchanged code, as they pin unchanged behaviour).
- [x] 2.3 Item 4, same file: a 0.7 result is ready with a token and has the decision of the same answer at 1 (characterisation).
- [x] 2.4 #240 item 2, `tests/unit/tools/intent-resolution-submit-override-warning.test.ts`: `applyExplicitSubmit` on its own
      (both directions, ten cases left alone), the AI-only truth table (explicit true/false x AI true/false x draft keyword or not),
      the divergence's AI body, and an omitted `submit`; two existing pins updated by the decision. RED: 19.
- [x] 2.5 `tests/unit/tools/intent-resolution-spec-activation-body.test.ts`: the activation characterisation updated to the
      imposed `submit`. RED: 1.

## 3. Implement (`src/tools/intent-resolution.ts`)

- [x] 3.1 `TARGET_ID_GUIDANCE`; the `TARGET_ID_REQUIRED` branch appends it to a kept sentence (D1).
- [x] 3.2 `deterministicGroundingFor`; `reconcileLocationFromRegex` as a wrapper over the unchanged
      `reconcileLocationValueFromRegex` (D2).
- [x] 3.3 `evaluateDispatchGate(result, log?)` and its one info line; the handler passes `{ logger, requestId }` (D3).
- [x] 3.4 `applyExplicitSubmit`, called before `applySubmitOverrideWarning` (D5).
- [x] 3.5 Comments: `buildSubmitOverrideWarning`, `checkAiEntityConfidence`, `keepsServiceGuidance`, the harness's
      `SUBMIT_OVERRIDE_NOT_APPLIED_WARNING`.
- [x] 3.6 `tests/unit/tools/intent-resolution-confidence-numbers-ingress.test.ts`: the one #313 pin item 2 changes by decision
      ("both paths agree with no object") now expects the carried grounding.

## 4. Verify

- [x] 4.1 The five feature files, each alone: green.
- [x] 4.2 Every unit test file that imports `intent-resolution` or its harnesses (79 files), each alone: green (one file skips
      without the knowledge-base submodule, as on `main`).
- [x] 4.3 Mutation checks: revert each fix and see its tests fail, then restore (PR body lists them).
- [x] 4.4 `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78).
- [x] 4.5 `openspec validate settle-resolve-intent-open-questions --strict`; the docs guards
      (`tests/unit/docs/doc-code-paths.test.ts`, `tests/unit/openspec/cited-change-paths.test.ts`), each alone.

## 5. Docs and release notes

- [x] 5.1 `docs/nlp-natural-language-guide.md`: the combined sentence, the explicit `submit` on every path, what `confidence`
      means on a ready result, and the grounded location of an answer with no entity numbers.
- [x] 5.2 `changelog.d/326-resolve-intent-open-questions.bugfix.md`.

## 6. Review and PR

- [x] 6.1 Cross-Agent Review (`type: code`) per `docs/cross-agent-reviews.md`: Codex, APPROVE, no actionable findings.
- [x] 6.2 PR #336 (`fix(resolve-intent): ...`, `Closes #326`, `Closes #240`); the CI result is recorded in the PR body. Not merged.
