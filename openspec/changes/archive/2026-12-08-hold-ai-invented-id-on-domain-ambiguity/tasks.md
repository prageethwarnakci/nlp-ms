Owners: tester owns `tests/integration/`, coder owns `tests/unit/`, production code, docs it touches in this change and the changelog
fragment. Run only the tests named here, never `npm run test:unit` or `npm run test:integration` without a pattern. The worktree is
`/Users/prageeth.warnak/workspace/ai/nlp-ms/.claude/worktrees/agent-ab069ee64dcac3fa3`, branch
`agent/dispatch-issue-471-hold-ai-invented-id-conditional`. Do not use the shared `nlp-ms-test` cluster from a unit task.

## 1. Spec fix of the #467 change (coder)

- [x] 1.1 In `openspec/changes/hold-ai-destructive-on-domain-ambiguity/specs/dispatch-confirmation-gate/spec.md`, split the scenario "The check
  is idempotent" (review CR-006 of #467: two WHEN cases, one THEN) into one scenario per case, each with its own outcome. Verify with
  `openspec validate hold-ai-destructive-on-domain-ambiguity --strict`.

## 2. Unit tests first (coder): RED

- [x] 2.1 Add `tests/unit/tools/helpers/domain-ambiguity-hold-harness.ts` (the shapes of a domain-ambiguity merge and one resolve of a query,
  moved out of the #467 test so the two test files share them and no mock or fixture block is copied), and switch
  `intent-resolution-ai-destructive-domain-ambiguity-hold.test.ts` to it. Verify that file is still green.
- [x] 2.2 Add `tests/unit/tools/operation-classifier-typed-target-ids.test.ts` (`extractTypedTargetIds`: every occurrence, case kept, whole
  token, a report id and a non-id word not read, emoji, a non-string).
- [x] 2.3 Add `tests/unit/tools/intent-resolution-ai-conditional-invented-id-hold.test.ts`: handler level (each of the four conditional
  operations held, `override: true` refused at `dispatchIntent` with `HOLD_NOT_OVERRIDABLE`, nothing sent; a typed id unchanged, the
  override accepted as before; a conditional operation with no id withheld by `TARGET_ID_REQUIRED`; creates, reads and a destructive
  operation) and merge level (a different, longer, partial, differently cased id; an id in the text after no noun; no text; two typed ids;
  one untyped id among typed ones; each target key; a non-string id; the classification's own ids without text; the class by catalogue
  not label; idempotence; the AI-flagged direction; the message: services named, "and N more", no usable name, a hostile service name, a
  hostile id (long, line break, `user:password@host` built at run time with `dummyValue`), a non-string id, the first of several ids,
  the items to name). Verify RED with
  `npx vitest run --config=vitest.unit.config.ts intent-resolution-ai-conditional-invented-id-hold operation-classifier-typed-target-ids`:
  the held cases fail because no `AI_ONLY_UNCORROBORATED` is present, the pure function because it does not exist, the message cases
  because the old text is returned.

## 3. Implementation (coder)

- [x] 3.1 `src/tools/operation-classifier.ts`: `extractTypedTargetIds` over the existing id rules (one shared pattern builder and one
  `looksLikeId`, `extractIdAfter` unchanged in behaviour). Verify the classifier unit files stay green.
- [x] 3.2 `src/tools/intent-resolution.ts`: `untypedTargetIds`, the conditional branch of `aiOnlyHoldIsDue`, `domainAmbiguityHoldMessage`
  (`contestedServiceNames` / `formatServiceNames` split out of `formatContestedServices`), the optional `instruction` of
  `withheldClosingSentence`, the request text passed from `mergeAIandRegexResults` to `applyAiOnlyProvenanceWarning`. Verify GREEN on the
  same patterns, `npx tsc --noEmit`, `npx eslint src/tools`.

## 4. Unit fixture fallout (coder)

- [x] 4.1 `intent-resolution-ai-destructive-domain-ambiguity-hold.test.ts`: the pinned message of the destructive hold (the new text), the test
  that read the failure reason out of the message (it reads the logged reason now), and the helper imports.
- [x] 4.2 `intent-resolution-verification.test.ts`: the row "the deterministic path flagged a domain ambiguity of a create, the AI resolved
  another operation" answers a conditional operation with a draft id the request does not carry, so it now also lists
  `AI_ONLY_UNCORROBORATED`. Verify the whole `tests/unit/tools` directory is green.

## 5. Docs and changelog (coder)

- [x] 5.1 `docs/analysis/intent-resolution-pipeline.md` and `docs/nlp-natural-language-guide.md`: the conditional hold, the typed-id rule and
  the new message. `changelog.d/hold-ai-invented-id-on-domain-ambiguity.bugfix.md` (bugfix: design D7); the #408 fragment no longer
  quotes the old message.

## 6. Integration tests (tester): not edited by the coder

These integration tests pin the old wording or the old "conditional stays overridable" behaviour and need a tester's update (RED first on
the new text, then GREEN with `npm run test:integration -- ai-stub-resolve-intent`):

- `tests/integration/tools/ai-stub-resolve-intent.test.ts`, the case "an AI-chosen destructive operation on a domain-ambiguity result is
  held by an AI_ONLY_UNCORROBORATED no override lifts ..." (near line 1331): the constant `AI_CHOSEN_DESTRUCTIVE_HOLD` (near line 377) uses the
  closing sentence `dispatchWithheldResendSentence()`, which the hold on a domain ambiguity no longer ends with;
  `expectHeldWithoutOverride` (near line 453) splits the message on that sentence and asserts the AI's value is not in the message (the id
  now appears, bounded); the assertion `stringContaining('(DOMAIN_AMBIGUITY)')` (near line 1379) no longer holds. Add a case for a
  conditional operation with an invented id (held) and with a typed id (overridable).
- `tests/integration/tools/helpers/gating-warning-text.ts` and the header comments of
  `tests/integration/tools/intent-resolution-gating-warning-messages.test.ts` (near lines 19-22 and 58-59): describe the hold's form 2 for
  the ordinary AI-only hold only; the domain-ambiguity hold has its own text.
- `tests/integration/tools/domain-ambiguity-override-gate.test.ts` runs against a live AI and asserts the overridable divergence for a
  create; a live AI that answers a conditional operation with an id it made up would now be held (not expected, listed for completeness).

## 7. Review, release and archive order

- [x] 7.1 Cross-Agent Review (type code), CI green, squash-merge. The PR cites the owner decision on #471 (2026-12-08, option 2). (PR #490 merged as 674748e1 with all 22 checks passed; the review findings were not re-read at archive time.)
- [x] 7.2 Archive order: `hold-ai-destructive-on-domain-ambiguity` (#408, PR #467, merged, not yet archived) **before** this change, because
  the MODIFIED deltas here target requirements that change adds ("An AI-chosen destructive operation on a domain-ambiguity result is held
  without override" in `dispatch-confirmation-gate`, and its modified text of "A write resolved by the AI path alone stays dispatch-gated"
  in `ai-fuzzy-match-confidence-gate`). Several older changes (`sign-dispatch-verdict-and-single-use-tokens`, `close-contradicted-reading-gaps`,
  `hold-on-contradicted-verification` and the others still under `openspec/changes/`) modify the same requirement and are archived first
  by their own order. Verify with `openspec validate hold-ai-invented-id-on-domain-ambiguity --strict` once #408 is archived. (Done by #441: #408's change was archived first, and this one validates strictly.)
