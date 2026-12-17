## 1. Observe (read-only, before any production edit)

- [x] 1.1 Map every writer and reader of the top-level `guidance`, the two statements that copy it between results, and
  which result object reaches the caller on each merge path. Done when `design.md` Context holds the map with file:line at
  `de29b4cf`.
- [x] 1.2 Re-observe the four places and the dispatch-ready case on `de29b4cf` with a handler-level probe (an AI guidance
  `HOSTILE` against a control without one), and check which places the shared harness can reach. Done when `design.md`
  "Before and after" records it.

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/helpers/reasoning-summary-harness.ts`: an opt-in second knowledge-base domain
  (`installKb({ secondDomain: true })`) so the deterministic path can be domain-ambiguous while the AI resolves (place 3
  through the handler). Existing callers are unaffected (the option defaults off). Status: done.
- [x] 2.2 `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts`: flip the four `Residual:` tests to the service's
  sentence and rename their block; update the direct `validateAIResolvedResult` copy test to the hold-aside contract (the
  identity test for an honest or absent guidance is unchanged). Status: done.
- [x] 2.3 New handler-level tests on the shared harness, in the same file (it already holds every service sentence and the
  AI paths, so nothing is copied), in a second top-level block "a sentence the service writes takes precedence over an
  AI-written guidance (issue #270)": places 1, 2 (verified and unverified) and 3 with `HOSTILE`, each against a control
  without AI guidance and asserting the whole response equals the control's; the trap (the domain-ambiguity sentence
  survives the M4 block, a renegotiation sentence survives the proceed-or-re-send check); the M4 sentence winning over an
  AI sentence carried from the AI's domain-ambiguous side; the AI's sentence kept on the five AI paths and on a dispatch-ready
  result (out of scope, pinned as it is); never added to a deterministic-only result; the log line without text; place 4,
  the slot's serialisation and `releaseHeldAiGuidance` at the function level in the handler's order. Status: done, 18 new
  tests (66 in the file).
- [x] 2.4 Run the file alone on the unmodified code. Status: done. 15 failed, 51 passed. Every failure is the AI's text
  where the service's sentence is expected (the four flipped tests, places 1-3, the domain-ambiguity trap, the carried AI
  sentence under M4), `releaseHeldAiGuidance` not existing (place 4, the two release tests, the copy test) or the log line
  missing. The controls that passed: the renegotiation trap, the AI's sentence on the five AI paths and on the dispatch-ready
  result, the deterministic-only result, and #267's 48 tests apart from the five changed on purpose.

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: `HELD_AI_GUIDANCE` and its slot on `IntentResolutionResult`; the tail of #267's
  block in `validateAIResolvedResult` moves the bounded sentence into the slot; the twin carry line beside place 3;
  `releaseHeldAiGuidance` (before `handleResolveIntentTool`) and its call after `applyInterpretedGuidance`. The four
  checks, the M4 block and `intent-reasoning-summary.ts` are not edited; nothing at `:638-646` or `:4397-4403`
  (issue #271). Hunks, at `main` line numbers: `:133`, `:161-162`, `:688-701`, `:2017`, `:4309`, `:4569`.
- [x] 3.2 The file passes: 66 of 66.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 A sixth phase in the positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts`: the diverging AI
  operation with two valid candidates and no reasons, plus an AI `guidance` canary; the response carries
  `Ambiguous operation — please clarify: createIntent; submitExistingDraft`, the two `operationCandidates`, and no canary.
  Header comment updated. It cannot run here (no local cluster by the owner's choice, no `OPENAI_API_KEY`, no
  knowledge-base submodule); its first run is CI job `integration-test (ai-stub)`. Status: written; lint clean and
  `typecheck:tests` at its baseline.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: #267's paragraph now points on, and a new paragraph says where the
  AI's guidance is held, where it is released, the consequence under M4, and what is still open.
- [x] 5.2 Changelog fragment `changelog.d/service-guidance-wins-over-ai-guidance.bugfix.md`.

## 6. Verify

- [x] 6.1 Run only the feature's files, each alone. Status: done, all pass: `intent-resolution-ai-guidance-bound` 66,
  `intent-resolution-interpreted-guidance` 42, `intent-resolution-ambiguity-guidance-precedence` 3, `intent-resolution-merge`
  151, `intent-resolution-deterministic-partial` 111, `intent-resolution-reasoning-status` 60,
  `intent-resolution-fail-closed-dispatch-gate` 118, `intent-resolution-ai-only-dispatch-gate` 84,
  `intent-resolution-output-schema` 24, `intent-resolution-field-stripping` 16, `intent-resolution-spec-field-stripping` 9,
  and the other files that call `validateAIResolvedResult` or use the harnesses: `dispatch-intent-signed-body-resolve-roundtrip`
  7, `intent-resolution-ai-field-trust` 19, `intent-resolution-ai-only-hold-operation-match` 55,
  `intent-resolution-ai-text-bounds` 132, `intent-resolution-ai-warning-sanitization` 22,
  `intent-resolution-candidate-reason-bound` 18, `intent-resolution-candidate-shape` 36, `intent-resolution-divergence-gate`
  25, `intent-resolution-interpreted-query` 195, `intent-resolution-location-gate-rescue` 34,
  `intent-resolution-operation-candidates-strip` 18, `intent-resolution-prompt-contract` 45,
  `intent-resolution-read-delete-skip-ai` 7, `intent-resolution-service-owned-warning-reasons` 192,
  `intent-resolution-spec-activation-body` 21, `intent-resolution-submit-override-warning` 127, `operation-candidate-shape` 46;
  and the files that assert on `guidance`: `intent-resolution` 32, `intent-resolution-fallback` 57, `mcp-structured-output` 6,
  `dispatch-intent-override` 42, `intent-resolution-spec-activation` 6, `operation-handler-wiring` 14, plus
  `static-check-baselines` 34. `npm run build` clean, `npm run lint` clean, `npm run typecheck:tests` 78 (the baseline),
  `openspec validate service-guidance-wins-over-ai-guidance --strict` valid. The full unit and integration suites were not
  run, as the repository instructions say.
- [x] 6.2 Mutation checks on `intent-resolution-ai-guidance-bound`, each restored byte for byte (checksum compared): no hold
  (the sentence left in `guidance`, #267's behaviour), 14 failed; a release that always overwrites, 16 failed; no release,
  28 failed; the release moved before `applyInterpretedGuidance`, 3 failed; the place-3 carry removed, 4 failed; the slot
  not deleted, 2 failed; no log line, 1 failed. The naive fix the design rejects (D1 (e)) is caught too: the M4 check made
  unconditional, 1 failed (the domain-ambiguity trap); the proceed-or-re-send check made to ignore an existing guidance,
  1 failed (the renegotiation trap).

## 7. Archive order

- [x] 7.1 Archive this change after `bound-ai-text-in-resolve-intent` (introduces the `bounded-ai-text` capability) and
  `bound-ai-guidance-in-resolve-intent` (adds the requirement this change modifies). Status (archive, #306): done; the #306 archive PR archives `bound-ai-text-in-resolve-intent` and `bound-ai-guidance-in-resolve-intent` first, then this change.
