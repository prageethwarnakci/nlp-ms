## Why

The change `clarify-location-gate-warning-messages` made the two location warnings say that dispatch
is withheld and recorded the same gap in the other gating warnings as a follow-up (its task 7.8,
which named two of them). Reading the code shows the gap is wider: every reason in
`DISPATCH_GATING_WARNING_REASONS` withholds dispatch on its own, but only `LOCATION_NOT_GROUNDED`
says so.

- `OPERATION_DIVERGENCE`, `TARGETS_DIVERGENCE` and `CONSTRAINTS_DIVERGENCE` say "AI ... returned as
  authoritative", which reads as "proceed", while `dispatch.ready` is false.
- `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED` end "Use override:true to dispatch
  anyway." without saying that dispatch is withheld or what to confirm.
- All four `PREFERENCE_DIVERGENCE` variants gate dispatch too, including the "soft preference"
  variant whose own text says AI's value was kept, and none says so.
- `LOCATION_DIVERGENCE` is itself a sole gate whenever `LOCATION_NOT_GROUNDED` is absent (the
  deterministic location replaced AI's, or the operation is a read or a destructive one, for which
  `LOCATION_NOT_GROUNDED` is not raised), yet neither of its variants says dispatch is withheld.
  The earlier change left it relying on its neighbour.

The closing instruction is also not always true. `dispatchIntent` rejects `override:true` for an
operation that is unresolved (confidence 0.0) or ambiguous (it has candidates), with
`OVERRIDE_NOT_ALLOWED`, and a confidently resolved but verbless intent reaches exactly that state
alongside `DOMAIN_AMBIGUITY_DIVERGENCE` (the code comment at `src/tools/intent-resolution.ts:3764-3780`
describes it); plain `dispatchIntent` then answers `DISPATCH_NOT_READY` without mentioning override.
The merged `LOCATION_NOT_GROUNDED` text has the same unqualified imperative, so the design review
asked for it to be qualified, and the owner chose to qualify all eight gating messages.

Separately, the project's vocabulary is that the AI path "semantically reasoned" a misspelling,
never "corrected" it (the reason was renamed from `INPUT_TYPO_CORRECTED`), but the user guide, one
integration test title and the `ai-fuzzy-match-confidence-gate` spec still say "corrected" and "typo
correction".

## What Changes

- **BREAKING**: the `message` of all eight gating reasons, twelve templates in all, ends with one
  sentence, `Dispatch is withheld. Confirm the <thing>, then use override:true to dispatch if the
  operation allows an override.`, where <thing> is `location`, `operation`, `targets`,
  `constraints`, `preference`, `service` or `result`: `LOCATION_DIVERGENCE` (both variants),
  `OPERATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `PREFERENCE_DIVERGENCE`
  (four variants), `DOMAIN_AMBIGUITY_DIVERGENCE`, `AI_ONLY_UNCORROBORATED` and
  `LOCATION_NOT_GROUNDED`. For `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED` the sentence
  replaces the old closing "Use override:true to dispatch anyway."; `LOCATION_NOT_GROUNDED`, shipped by
  the previous change, is reworded a second time to the same two-sentence form (`..., so dispatch is
  withheld.` becomes a separate sentence and gains the qualifier; every other word is kept); the
  other texts are unchanged before the sentence. Anyone who matches on message text
  must update; the `reason` values, which do not change, are what to match on.
- Prose only. No `reason`, `code` or `httpStatus` changes, no change to when a warning is emitted,
  no change to which warnings gate dispatch (the gate reads `reason`, not `message`), and every
  interpolated value is kept.
- The sentence states what already happens, and its qualifier "if the operation allows an override"
  keeps it true when the dispatch layer would reject the override (unresolved or ambiguous
  operation, `OVERRIDE_NOT_ALLOWED`); that refusal explains itself at dispatch time.
- The user guide's "corrected"/"typo correction" prose (four places) and one integration test title
  say "semantically reasoned" or "misspelled"; the guide's hand-written `DOMAIN_AMBIGUITY_DIVERGENCE`
  sample is re-captured live where a stable input exists; `docs/nlp-dev-cluster-commands.md` loses
  one "regex-only" phrase.
- The `ai-fuzzy-match-confidence-gate` spec stops saying "typo correction" and "corrected term" in
  its requirements (its Purpose is edited directly when the change is archived, because a delta
  cannot change a Purpose).

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `intent-divergence-corroboration`: the requirement "Reconciliation warning messages call the
  non-AI path deterministic" pins each divergence template's exact text; it is MODIFIED so those
  scenarios carry the new text (scenario titles unchanged, the excluded `PREFERENCE_DIVERGENCE`
  variant is added as one more bullet of the existing preference scenario), and so its closing
  sentence and its "name the path" rule are accurate for the added sentence and for the one variant
  that names no path. A new requirement, "Every dispatch-gating reconciliation warning states that
  dispatch is withheld", is ADDED with three scenarios.
- `ai-fuzzy-match-confidence-gate`: "A write resolved by the AI path alone stays dispatch-gated"
  describes the `AI_ONLY_UNCORROBORATED` message in prose; it is MODIFIED to say the message states
  that dispatch is withheld, and gains one scenario that pins the exact text (a deliberate
  one-scenario widening, see design D6). "An unverified-location warning states that dispatch is
  withheld" (added by the previous change) is MODIFIED so the `LOCATION_NOT_GROUNDED` message is the
  new two-sentence form with the qualifier. Three requirements are MODIFIED only to replace "typo
  correction" and "corrected term" wording: "Unambiguous fuzzy service-type and location matches
  resolve", "Not-found, ambiguous or incomplete matches still fail" and "Existing dispatch gating
  for unverified locations is unchanged" (scenario titles unchanged).

## Impact

- **Code**: `src/tools/intent-resolution.ts`, the twelve templates (lines 694-695, 860, 941,
  1117-1122, 1147-1152, 1168-1173, 1195-1200, 1590-1595, 1898, 1945, 1983-1988 on main at 9b3482ff) and
  one small helper for the shared sentence. Logger calls, comments and identifiers are untouched.
- **API contract**: REST `POST /api/v1/nlp/resolutions` and the MCP `resolveIntent` tool return the
  new text in `warnings[].message`. Schemas are unchanged (`message` is a plain string).
- **Tests**: exact pins in `tests/unit/tools/intent-resolution-merge.test.ts` (lines 429-433,
  531-536, 636-641, 1184-1188, 1270-1274, 1385-1389, 1398-1402, 1439-1443, 1731-1735, 1746-1750 and
  the substring pin at 1545, and the `LOCATION_NOT_GROUNDED` helper constant and tests at 99-116 and
  1016-1038), `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts` (substring pins at
  665-667 and 822, and the `LOCATION_NOT_GROUNDED` fixture at 438, which must keep matching what
  `src` emits), the hand-written DOMAIN fixture at
  `tests/unit/tools/dispatch-intent-override.test.ts:445`; a new unit test that every gating
  reason's message says dispatch is withheld; a unit matrix that runs each of the eight reasons
  through the readiness calculation and asserts `dispatch.ready` is false with no token; and
  integration assertions on inputs that return identical reasons on five runs (the rest stay
  unit-only), including the merged
  `tests/integration/tools/intent-resolution-location-gate-messages.test.ts`, whose expected
  `LOCATION_NOT_GROUNDED` text changes.
- **Docs**: `docs/nlp-natural-language-guide.md` (vocabulary at four places, the `DOMAIN` sample, and
  the `LOCATION_NOT_GROUNDED` sample at about line 105, re-captured live),
  `docs/nlp-dev-cluster-commands.md` (one phrase), `docs/integration-test-coverage.md` if a file is
  added. `examples/knowledgebase/im` quotes none of these messages and is not touched.
- **Audit trail**: `resolutions.warnings` already holds the old text for rows written before this
  change; those rows are not migrated.
- **Release notes**: changelog fragment of type `breaking`.

## Non-goals

- No change to the dispatch gate, the override mechanism or `DISPATCH_GATING_WARNING_REASONS`.
  Whether the "soft preference" divergence should gate dispatch at all is a separate question that
  this change records and does not decide.
- No change to `AI_VALUE_UNCORROBORATED` and `AI_PATH_FAILED` (they do not gate) or to
  `AI_SEMANTICALLY_REASONED`. `LOCATION_NOT_GROUNDED` changes only in form and qualifier, as above.
- No change to `prompts/intent-resolution.md` (it is model-facing and already uses the right
  vocabulary), to historical changelog fragments, to `docs/analysis/*`, or to logger text.
- No change to `dispatchIntent`'s override rules or its `DISPATCH_NOT_READY` text.
