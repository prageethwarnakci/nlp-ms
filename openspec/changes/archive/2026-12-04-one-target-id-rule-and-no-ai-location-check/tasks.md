## 1. Observe (read-only, before any production edit)

- [x] 1.1 Map the two id checks that list their own keys (`aiHasTargetId`, the `TARGET_DRAFT_REQUIRED` condition), the exits of
  `doIntentResolution` that skip `applyLocationGroundingWarning`, and the branches an empty AI location reaches. Status: done; the
  map is in `design.md` Context.
- [x] 1.2 Reproduce each item through `handleResolveIntentTool` with a throwaway probe on the shared harness. Status: done; the
  outcomes are in `design.md` "Reproduction". Item 3 came back `dispatch.ready: true` with a token with no AI provider. The probe
  files were deleted.

## 2. Tests first (red)

- [x] 2.1 Extend `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` (not copied) with items 1 to 4. Run it alone on the
  unmodified source. Status: done, 61 new tests. Red: 39 failed, 231 passed (270). The failures were item 1's other-key rows (24),
  item 2's `id` rows, its stricter hold and its AI-only row (10), and item 3's unverified rows and the verbless row (5). The new
  tests that passed were the premises, the honest controls and item 4's pins.

## 3. Implement (green)

- [x] 3.1 `TARGET_DRAFT_REQUIRED` condition: `!targetIdOf(target)` (D1).
- [x] 3.2 `aiHasTargetId`: `!!targetIdOf(target)` (D2).
- [x] 3.3 No-AI branch of `doIntentResolution`: `applyLocationGroundingWarning(deterministicResult)` (D3).
- [x] 3.4 Run the test file alone. Status: 270 passed (270).

## 4. Mutation checks

- [x] 4.1 Revert each fix in turn, run the test file alone, see it fail, restore it. Status: done, all killed, source restored
  byte-identical.
  - M1 the draft check back to `!target.draftId`: 24 failed.
  - M1b the draft check with only `id` added (`!id && !draftId`): 16 failed (the `intentId` and `specId` rows).
  - M2 the read exemption back to `intentId || draftId || specId`: 10 failed.
  - M3 the no-AI exit without `applyLocationGroundingWarning`: 5 failed.

## 5. Existing tests (each file alone, never the full suite)

- [x] 5.1 Every unit test file that reaches the changed code, each alone, before and after. Status: 65 files (every file under
  `tests/unit` that imports `intent-resolution` or one of the shared resolve/dispatch harnesses, or calls
  `handleResolveIntentTool`, except the extended file). Before and after are identical: every file passes (3135 tests; one file,
  `intent-resolution-shorthand-phrasing`, is all skipped, as before). No existing test pinned the old behaviour.
- [x] 5.2 `npm run build`, `npm run lint` clean; `npm run typecheck:tests` not above its baseline of 78. Status: clean; 78.

## 6. Docs, changelog, spec

- [x] 6.1 `docs/nlp-natural-language-guide.md`: the no-AI path's `LOCATION_NOT_GROUNDED` (one bullet). `docs/analysis/**` is not
  edited: open PR #309 changes it.
- [x] 6.2 `changelog.d/one-target-id-rule-and-no-ai-location-check.bugfix.md`.
- [x] 6.3 Delta specs for `dispatch-confirmation-gate` and `ai-fuzzy-match-confidence-gate`;
  `openspec validate one-target-id-rule-and-no-ai-location-check --strict`. Status: valid.

## 7. Review and PR

- [x] 7.1 Open the PR (Closes #314) and the Cross-Agent Review request together; resolve every finding. Status (archive, #330): done; PR #323 (`Closes #314`) records the request file and a Codex (`gpt-5.6-terra`, medium) review run with `codex exec`: no actionable findings.
- [x] 7.2 Record the CI result in the PR body. Status (archive, #330): done; PR #323 records CI run 47272672582 on `a46a2e32` passing 18/18 jobs, and one labeler run cancelled by its concurrency group and re-run once to success. Merged as `c6ca6fd0`.
