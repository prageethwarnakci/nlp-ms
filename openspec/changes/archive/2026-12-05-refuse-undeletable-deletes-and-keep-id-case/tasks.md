## 1. Observe (read-only, before any production edit)

- [x] 1.1 Read issue #343; map the destructive branch, `extractIdAfter`'s callers, `classifyReportRead`, the resolveIntent early
      returns and AI bypass, the M4 `unknown` branch, `aiOnlyResultIsCorroborated` and the override refusal to file:line on
      `aa3a56c2` (`design.md` Context)
- [x] 1.2 Check the IC-MS/ID-MS contract for an id pattern (`catalogue/intent-operations.openapi.yaml`: every id is
      `{ type: string }`, no pattern) and the stub IC-MS's ids (`IR-<uuid>-001`): no evidence ids are lowercase, so keep case
- [x] 1.3 Confirm no test, eval row or caller depends on lowercased deterministic ids or on a report/spec delete being
      `deleteIntent` (searched `tests/`, `src/evaluation/datasets/`, `src/`)

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/classifier-report-delete-and-id-case.test.ts` (new): the four texts of the issue and "delete intent
      int-1"; report and specification deletes refused, with the reason; negatives that stay `deleteIntent` (ids starting with a
      noun, longer words, no noun); case kept on every branch, and capitals that do not make an id; resolveIntent not ready,
      guidance, no AI call, no knowledge-base search, no `reasoning`; dispatch refused plainly and with override, nothing sent;
      mixed-case ids reach the request path. Red on the unmodified code: 40 of 55 failed (the 15 that passed are negatives that
      already held). Added after the first red run: "delete the report." (red on the unmodified code), "delete intent
      report.v1" (a negative, green before and after), and two `reasoning` assertions (a probe of the first version of 3.3 showed
      a `reasoning` block without an AI provider; D3's ordering removes it)
- [x] 2.2 `tests/integration/tools/dispatch-target-id-path.test.ts`: one workflow case on an intent created in the run: the
      report delete is refused end to end (override too), the report read resolves with the stub's `IR-` id as typed and reaches
      it, and "delete intent <id>" is still `deleteIntent`. Validated by the PR's CI run (no local cluster)

## 3. Fix

- [x] 3.1 `UNDELETABLE_NOUNS`, `undeletableDelete`, `UNSUPPORTED_REQUEST_REASON`, `isUnsupportedRequest`; the destructive branch
      refuses first (D1, D2)
- [x] 3.2 Every `extractIdAfter` call and `classifyReportRead` read the text as typed (D4)
- [x] 3.3 `doIntentResolution` sends an unsupported request to the deterministic path before the no-AI branch;
      `intentRegexResolution` returns it as a refinement with the reason (D3)
- [x] 3.4 Mutation-check each fix: revert it, see its test fail, restore (results in the PR description)
- [x] 3.5 Cross-agent review CR-001: a hyphenated compound ("delete intent-report rep-2 of intent int-1") was
      `deleteIntent` of `int-1`, because the noun's lookbehind refused a `-`. The lookbehind now allows `-` and the
      `intent` prefix takes `-`/`_`; the target id is removed from the text before the noun check, so an id that ends in a
      noun (`q3-report`) is still an id (D1). Red: 7 of 69 failed (the compound forms; the three new id negatives passed
      already). Green 69/69. M7 noun checked on the text with the id still in it: 3 failed; M8 lookbehind refuses `-`
      again: 7 failed
- [x] 3.6 Cross-agent review CR-002: 3.5 removed every copy of the target id's text, so "delete intent intent-report and
      delete its intent-report rep-2" was `deleteIntent` of `intent-report`. `extractIdMatchAfter` returns the id with its
      position, and only that occurrence is taken out (D1). Red: 3 of 75 failed; green 75/75. M9 every copy removed again: 3
      failed
- [x] 3.7 Cross-agent review CR-003: "delete intent.report rep-2 of intent int-1" was still `deleteIntent` of `int-1`, and so
      was "delete report-7 of intent int-1" (an id written onto the noun). A noun now counts wherever it is not next to a letter
      or digit, with no exception for punctuation; the target-id removal of 3.5/3.6 keeps "delete intent report-7" a delete of
      that intent (D1). Red on the CR-002 rule (M10): 6 of 85 failed; green 85/85. Before/after run of the classifier over
      the 66 delete texts with "report" or "spec" found in `tests/`, `src/evaluation/`, `docs/` and the prompts: only the new
      test rows changed

## 4. Docs

- [x] 4.1 `docs/nlp-natural-language-guide.md`: ids keep case; a delete of a report or a specification, with the guidance text
      and the two dispatch refusals captured from the code
- [x] 4.2 `docs/analysis/intent-resolution-pipeline.md`: the classifier section
- [x] 4.3 `changelog.d/343-refuse-report-delete-and-keep-id-case.bugfix.md`
