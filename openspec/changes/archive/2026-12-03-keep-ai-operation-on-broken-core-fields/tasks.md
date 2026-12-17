## 1. Observe (read-only, before any production edit)

- [x] 1.1 Find every reader of "the AI wrote no operation" and every reader of the three fields. Status: done (`HEAD f6da3ba2`):
  the five merge fallbacks and the read/destructive exemption; table in `design.md` Context.
- [x] 1.2 Probe each field (missing, wrong type, `null`) through the real handler on the unmodified code (throwaway file), on the
  four AI paths, reads and the confirmed-live shape, posting each response to `dispatchIntent` with its token and with
  `override: true, dryRun: true`. Status: done; reproduced on the both-resolved divergence (nine of nine shapes and a non-object,
  a real POST sent with the token) and, by a second route, on a read divergence. Table in `design.md`.

## 2. Tests first (red)

- [x] 2.1 `tests/unit/tools/intent-resolution-operation-core-fields.test.ts` (handler-level, on the shared harness, no fixture
  copied): the nine shapes and a non-object on the four paths against each path's honest decision; the divergence hold with
  `dispatchIntent` without a token and under `override: true, dryRun: true`; the read divergence; the confirmed-live shape; the
  warning; the honest answer and an absent operation unchanged. Status: done, 76 tests; 96 after review (7.1).
- [x] 2.2 `tests/unit/tools/operation-object-check.test.ts`: rows for `inScope` (each broken type, a catalogued and an
  uncatalogued name, identity for a boolean) and for a non-object value. Status: done, 32 rows added (153 in the file).
- [x] 2.3 Existing tests that pinned the drop: #273's warning constant in
  `intent-resolution-operation-object-shape.test.ts`; the two `validateAIResolvedResult` "strips an incomplete operation object"
  tests in `intent-resolution-merge.test.ts` (now "keeps ... with the service's values"), and one stale comment there.
  Status: done.
- [x] 2.4 Run each file alone on the unmodified code; record red and green counts. Status: done (re-measured with the final
  test files). Handler file: 49 of 76 failed (67 of 96 with the tests review added, 7.1), each on an assertion (the divergence released with a token, the deterministic
  operation where the AI's was expected, the AI path failing on the read, the warning's text); 27 passed: the guards that must
  hold before and after (a broken `operationClass` or `inScope` on the three paths whose decision did not change, a broken
  `operation` on the read decided as an honest `unknown`, the confirmed-live shape with the deterministic path resolved, an
  honest answer writing no warning, an absent operation; after review, also the two honest merge-level controls). Helper file: 18 of 153 failed (the `inScope` and non-object rows; the
  `operation`/`operationClass` rows of other types pass already, as #271 wrote those rules for every type). #273's handler file:
  3 of 96 failed (the warning's text, on its three paths). Merge file: 2 of 151 failed (the two pinned drops).

## 3. Fix

- [x] 3.1 `src/tools/operation-classifier.ts`: `checkAiOperationObject` checks `inScope` and reads a non-object value as `{}`.
  Status: done (`:589-600` doc, `:611-612`, `:639`).
- [x] 3.2 `src/tools/intent-resolution.ts`: the three-field block keeps its type test and warning (new suffix) and no longer
  drops the object; the stale comment in the merge's domain-ambiguity branch. Nothing else. Status: done (`:638-653`,
  `:656-662`, `:2052-2054`).
- [x] 3.3 Re-run the probe on the fixed code; record the "Before and after" table in `design.md`. Status: done.
- [x] 3.4 Every file of 2.x passes; mutation-check each rule. Status: done: 76/76 (96/96 after 7.1), 153/153, 96/96, 151/151. 13 mutants, each
  run against the four files, all killed: `inScope` not checked; broken `inScope` always `true`; always `false`; replaced even
  when a boolean; a non-object read as an object; an array read as an object; the drop restored; the drop kept for unresolved
  answers only (design D1 (b)); for resolved answers only; the warning not written; the warning logging the object; the old
  warning text; a non-object `operation` dropped.

## 4. Integration (CI job `ai-stub`)

- [x] 4.1 An eighth phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`: the diverging operation with `inScope`
  missing must come back as the AI's operation with the catalogue's scope, held, with no token. Lint and `typecheck:tests`; not
  run here (no cluster, by the owner's instruction). Status: written; lint clean, `typecheck:tests` at its baseline,
  `tests/unit/ci/ai-stub-runner-wiring.test.ts` 63 of 63. First real run is CI.

## 5. Docs and changelog

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md`: the operation object paragraph, and a new one after it.
- [x] 5.2 Changelog fragment `changelog.d/keep-ai-operation-on-broken-core-fields.bugfix.md`.

## 6. Verify

- [x] 6.1 Each related unit file alone, after the fix (the four changed files also before it, 2.4). `npm run build`,
  `npm run lint`, `npm run typecheck:tests` (baseline 78), `openspec validate keep-ai-operation-on-broken-core-fields --strict`.
  Status: done. 36 related files each alone, all
  passing (#271's two files, #269's and #259's candidate files, the AI guidance bound, fail-closed and both AI-only gate files,
  both output-schema files, field stripping, merge, deterministic-partial, reasoning-status, the dispatch override, override
  audit, class trust and signed-body files, AI text bounds, warning sanitization, AI field trust, corroboration, divergence
  gate, audit mapping, candidates strip, spec activation, submit override, the classifier files); the other 26
  `intent-resolution-*`, `dispatch-*` and `operation-*` files each alone, all passing (`intent-resolution-shorthand-phrasing` is
  skipped by its own configuration). Build and lint clean, `typecheck:tests` 78 (the baseline), the change validates.

## 7. Cross-Agent Review

- [x] 7.1 Review of PR #280 (`codex exec` failed with a usage-limit error; the `reviewer` subagent ran as the fallback):
  APPROVE, two Low, non-blocking findings, both accepted. CR-001: D3 called the AI-only corroborated read/destructive decision
  under (b) "today's"; under the old drop it was held (the AI path failed the read exemption). Corrected in D3, the table and
  the Risks list; the spec scenario, the analysis doc and the changelog now say a broken `operationClass` gets the honest
  decision or a stricter one; a merge-level, hand-built block pins the row (a broken `inScope` equals the honest answer for
  `getIntent` and `deleteIntent`, a broken `operationClass` is withheld as `OPERATION_CLASS_MISMATCH`). CR-002: the read
  agreement row, `OPERATION_UNDETERMINED` and the override `UNKNOWN_OPERATION` for a broken name on every path, and the override
  `OVERRIDE_NOT_ALLOWED` for a non-object `operation` are now asserted. Red on the unmodified code: the 6 read-agreement rows
  and the 12 merge rows fail, the 2 honest merge controls pass. The "always false" mutant (M3) fails all 6 `inScope` merge
  rows.
