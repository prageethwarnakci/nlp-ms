## 1. Observe (read-only, before any production edit)

- [x] 1.1 Find every writer and reader of the top-level `guidance`, and the paths that carry the AI's result object into the
  response. Done when `design.md` Context names them with file:line. Status: done (`HEAD 3dcbfb70`): the AI (prompt `:44`,
  entering through `validateAIResolvedResult`, `:600`, called once at `:2705`) and nine service sentences; readers are the
  merge (`:1992-1994`, `:2163-2165`), four "only when unset" checks and the response; the audit row has no guidance column.
- [x] 1.2 Probe with the shared harness: an AI answer with a 5,000-character and a credential-shaped `guidance`, observing the
  response, the logger at all five levels and the audit write on the unmodified code. Done when `design.md` records it per
  path. Status: done. The text reaches the response in full and unmasked on every path that returns the AI's object (both
  resolved and dispatch-ready, AI only, neither with and without `refinementNeeded`, AI-ambiguous divergence); an object
  guidance makes the response fail the output schema; no log line and no audit write carries it. The probe was a throwaway
  file (deleted); the committed tests hold the same cases.
- [x] 1.3 Answer (a) when the AI's guidance survives versus is replaced, and whether suppression makes "bound" insufficient.
  Status: replaced only by the three renegotiation sentences (unconditional writes); it suppresses the service's sentence in
  four places (M4 `:4407`, `intent-reasoning-summary.ts:448`, `:1992`, `:2163`), each observed against a control run. A
  bounded sentence still suppresses: reported as the Residual for the owner, not fixed (task scope).

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` (handler-level, shared harness). Negative: long,
  credential-shaped, multi-line, non-string and blank guidance on each path that returns the AI's object; a 9 MiB guidance
  does not fail the request. Positive: honest short sentences and the prompt's examples, the 500/501 boundary, the dispatch
  decision unchanged, the bound log line carrying no text, identity of `validateAIResolvedResult`'s result, every
  service-written sentence byte for byte (with an AI guidance present where the service sentence wins), and the residual
  pinned. Every AI case proves the AI answer was used. Status: done, 48 tests.
- [x] 2.2 Run the new file alone on the unmodified code and record which cases fail (red) and which pass (controls).
  Status: done. 27 failed, 21 passed. Every failure is an assertion on the expected bounded value (long on five paths,
  credential on five paths, multi-line, six of the seven non-string or blank values, 9 MiB, the log line, the copy of
  `validateAIResolvedResult`, 501 characters, the dispatch comparison, the object no longer holding back the M4 sentence,
  and the four residual pins, which use the long text). The controls that passed: `null` (the response serialiser already
  drops it), the honest sentences on five paths, the prompt's two examples, identity for an honest or absent guidance, and
  all thirteen service sentences.

## 3. Fix

- [x] 3.1 `src/tools/intent-resolution.ts`: one block in `validateAIResolvedResult` between the warnings/errors sanitising and
  `if (!aiResult.resolved) return aiResult;`. Nothing else in the file changes (the operation-candidates block, the merge,
  the M4 block and `applyInterpretedGuidance` are untouched). Status: done; one hunk of 19 added lines after the
  sanitising block (`:680-698` after the edit), no import change.
- [x] 3.2 The new file passes. Status: done, 48 of 48.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 One added phase in the positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts`: the agreeing
  answer with a long, credential-shaped `guidance`. Asserts the AI path ran, the guidance is at most 500 characters and keeps
  its front, and the secret is nowhere in the response. Header comment updated. It cannot run in this environment (no
  cluster, no `OPENAI_API_KEY`, no knowledge-base submodule); its first real run is CI job `integration-test (ai-stub)`.
  Status: written; lint clean and `typecheck:tests` at its baseline.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: a paragraph on the AI's guidance after "Candidate reasons": where it
  is bounded, the rule, and the residual left for the owner.
- [x] 5.2 Changelog fragment `changelog.d/bound-ai-guidance-in-resolve-intent.bugfix.md`.

## 6. Verify

- [x] 6.1 Run only the feature's tests, each file alone: the new file, plus the existing files that touch the same code
  (the #250 and #259 files, field-stripping, fail-closed-dispatch-gate, ai-only-dispatch-gate, output-schema,
  deterministic-partial, reasoning-status, interpreted-guidance, ambiguity-guidance-precedence, merge). Then
  `npm run build`, `npm run lint`, `npm run typecheck:tests` (baseline 78) and
  `openspec validate bound-ai-guidance-in-resolve-intent --strict`. Mutation checks: remove the block; weaken the bound to
  `slice`; keep a non-string value; move the block after the `resolved` return.
  Status: done. Each file alone, all pass: the new file 48; `intent-resolution-candidate-reason-bound` 18,
  `operation-candidate-reason-bound` 22, `intent-resolution-ai-text-bounds` 132, `intent-resolution-ai-warning-sanitization` 22,
  `safe-error-text` 109, `intent-resolution-field-stripping` 16, `intent-resolution-spec-field-stripping` 9,
  `intent-resolution-fail-closed-dispatch-gate` 118, `intent-resolution-ai-only-dispatch-gate` 84,
  `intent-resolution-output-schema` 24, `intent-resolution-deterministic-partial` 111, `intent-resolution-reasoning-status` 60,
  `intent-resolution-interpreted-guidance` 42, `intent-resolution-ambiguity-guidance-precedence` 3, `intent-resolution-merge` 151,
  `intent-resolution-operation-candidates-strip` 18, `intent-resolution-service-owned-warning-reasons` 192,
  `intent-resolution-interpreted-query` 195, `intent-resolution-location-gate-rescue` 34, `intent-resolution-ai-field-trust` 19,
  `intent-resolution-submit-override-warning` 127, `intent-resolution-spec-activation-body` 21,
  `intent-resolution-ai-only-hold-operation-match` 55, `dispatch-intent-signed-body-resolve-roundtrip` 7,
  `intent-resolution-fallback` 57, `intent-resolution-read-delete-skip-ai` 7, `intent-resolution-divergence-gate` 25.
  `npm run build` clean, `npm run lint` clean, `npm run typecheck:tests` 78 (the baseline), openspec valid. Mutations, each on
  the new file and then restored byte for byte (checksum compared): block removed, 27 failed; bound weakened to
  `slice(0, 500)`, 20 failed; a non-string value kept, 6 failed; block moved after the `resolved` return, 13 failed; an empty
  string kept, 1 failed. The full unit and integration suites were not run, as the repository instructions say.
