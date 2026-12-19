## 1. Observe (read-only, before any production edit)

- [x] 1.1 Map where the reasoning summary is computed, what the deterministic snapshot holds, what the deterministic result
  carries on each return, and which fields the merge compares. Status: done; the map is in `design.md` Context.
- [x] 1.2 Reproduce every path through `handleResolveIntentTool` with a throwaway probe on the shared harness. Status: done; the
  outcomes are in `design.md` "Reproduction". An AI answer with a different specification or service type is dispatch-ready with
  a token and no warning. The probe file was deleted.

## 2. Tests first (red)

- [x] 2.1 Write `tests/unit/tools/intent-resolution-verification.test.ts` on the shared harnesses (not copied): the pure
  `buildVerification` rules, the handler table over the paths and fields, honest-answer controls, the forged key, no gating, the
  schema, the `dispatchIntent` input, the log line. Run it alone on the unmodified source and record the red count. Status: 137
  tests, 89 failed and 48 passed on the unmodified source. The 48 that passed pin behaviour that must not move: the snapshot's
  unresolved and empty-string rows, the 14 omission rows, the 18 "same decision and warnings as before" rows, the two gate rows,
  the schema-optional row, the no-AI log row, and 10 forged-key rows where the forged value did not reach the response on `main`
  either (every shape on the path where the AI flagged the ambiguity, whose response is the deterministic one, and the `null`
  shape on the other paths). Two tests were added after the implementation, for the failure path (a throw in
  the step omits the field): the control fails on the unmodified source, and the throw case is mutation-checked (4.1).
- [x] 2.2 Add one phase to `tests/integration/tools/ai-stub-resolve-intent.test.ts` (owned by #236 this round): the agreeing
  scripted answer plus a forged `verification`, over REST. Validated by the PR's CI run (no local cluster).

## 3. Implement (green)

- [x] 3.1 `summary.ts`: the states and the `ResolutionVerification` type; the snapshot's deterministic service type,
  specification id and grounded location id; `buildVerification` (D3-D5); `stripAiServiceFields` removes `verification` (D6);
  `applyReasoningFields` sets it beside `reasoning` and logs the states (D1, D9).
- [x] 3.2 `intent-resolution.ts`: `verification?` on `IntentResolutionResult`; the optional field in
  `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` after `reasoning` (D8).
- [x] 3.3 Run the new test file alone; all pass. Status: 139 passed (139).

## 4. Mutation checks

- [x] 4.1 Revert each rule in turn, run the new file alone, see it fail, restore it: the strip of the AI's key; the grounded-only
  location; `unknown` as no value; the resolved-only entity values; the omission with no AI or a failed AI path; the omission for
  an unresolved result; the overall rule; the strict returned side. Status: every mutation failed tests, and the source was
  restored byte-identical after each. Failed of 137: strip 8; grounded-only location 5; `unknown` 3; resolved-only values 1;
  no-AI/failed-AI omission 10; unresolved omission 3; overall rule 2; lenient returned side 21; also the log line without the
  states 1, the schema without the field 7, the gate reading `contradicted` 4, the step not called 15. The strip reverted fails
  the later failure-path test as well.

## 5. Existing tests (each file alone, never the full suite)

- [x] 5.1 Every existing unit test file for the code touched, each alone: the reasoning summary files, the output schema, the
  AI-answer path files, the dispatch harness files. Status: 71 files that import the touched modules or their harnesses, plus the
  two MCP output-schema files, each run alone. All pass except one test in
  `intent-resolution-deterministic-partial.test.ts` that pinned "only `warnings` and `reasoning` change" on `applyReasoningFields`:
  the step now also writes `verification`, so that key is excluded beside `reasoning` (111 passed after). The real-KB file
  `intent-resolution-shorthand-phrasing.test.ts` skips without the KB submodule, as on `main`.
- [x] 5.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` not above its baseline of 78. Status: clean; 78.

## 6. Docs, changelog, spec

- [x] 6.1 `docs/nlp-natural-language-guide.md`: the field, the field map, when it is present, what not to read into it.
- [x] 6.2 `docs/analysis/intent-resolution-pipeline.md`: the step and the field map (cited by symbol name).
- [x] 6.3 `changelog.d/236-verify-ai-reading-per-field.feature.md`.
- [x] 6.4 `openspec validate verify-ai-reading-per-field --strict`; run the two doc guards alone
  (`tests/unit/docs/doc-code-paths.test.ts`, `tests/unit/openspec/cited-change-paths.test.ts`). Status: valid; 55 and 11 passed.

## 7. Review and PR

- [x] 7.1 Open the PR (Closes #236, the explicit output-schema change) and the Cross-Agent Review request together; resolve every
  finding. (PR #334 merged as 5f454b6f; the review findings were not re-read at archive time.)
- [x] 7.2 Record the CI result in the PR body. (PR #334: all 20 checks passed, 1 neutral.)
