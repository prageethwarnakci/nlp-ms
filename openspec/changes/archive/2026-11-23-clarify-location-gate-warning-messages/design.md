## Context

See proposal.md - Why. Current state (line numbers are `src/tools/intent-resolution.ts`
on main at 9229558a unless another file is named; each was checked by reading that
revision):

- Two message templates change:

  | Line | `reason` | Old text | New text |
  |---|---|---|---|
  | 695 | `LOCATION_DIVERGENCE` (AI's value kept) | `AI and deterministic resolution disagreed on location; AI's value was kept ("<AI id>"), but the deterministic path independently computed a different value ("<det id>").` | `AI and deterministic resolution disagreed on location; AI's value was kept ("<AI id>"), but the deterministic path computed a different value ("<det id>") that it could not verify against knowledge base aliases.` |
  | 1945 | `LOCATION_NOT_GROUNDED` | `Location "<id>" was resolved but not verified against knowledge base aliases. Use override:true to dispatch anyway.` | `Location "<id>" was resolved but could not be verified deterministically against knowledge base aliases, so dispatch is withheld. Confirm the location, then use override:true to dispatch.` |

  The other `LOCATION_DIVERGENCE` variant (line 694, the deterministic location
  replaces AI's) is unchanged.
- Both reasons gate dispatch. `LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED` are
  members of `DISPATCH_GATING_WARNING_REASONS` (lines 898-906), and the dispatch gate
  reads `reason`, never `message`: the final dispatch calculation is
  `DISPATCH_GATING_WARNING_REASONS.has(w.reason)` at line 3853 (lines 3853-3887). The same
  check at line 1981 is the early-return guard inside `applyAiOnlyProvenanceWarning`, not
  the dispatch gate. Nothing in `src/` or `packages/` reads a warning's message
  programmatically.
- `LOCATION_NOT_GROUNDED` is raised by `applyLocationGroundingWarning` (lines
  1925-1948) for any result that is `resolved`, has a non-empty `constraints.locationId`,
  is not a read or destructive operation, and whose
  `entityConfidence.locationStatus` is not `grounded`. It does not look at which path
  produced the result. Its own doc comment (lines 1911-1924) says it fires "regardless of which
  path (or both, agreeing) produced it".
- `entityConfidence.locationStatus` on the merged result is the deterministic path's
  grounding determination: `mergeAIandRegexResults` copies it from `regexResult`
  (lines 662-664, "a caller reading locationStatus off the final merged result should
  always see regex's grounding determination"). The AI's own JSON schema does not define it (comment at
  line 1935), so an AI-only result normally has no status, which is not `grounded`. The
  AI's JSON is not schema-validated, which is why the provenance backstop
  `applyAiOnlyProvenanceWarning` exists (lines 1951-1969); this change does not touch it.
- AI's location is kept only when the deterministic value is not a grounded exact match.
  `shouldOverride = regexLocationConfidence > aiLocationConfidence ||
  (regexIsGroundedExactMatch && aiAndRegexDisagree)` (lines 677-679), and the
  `LOCATION_DIVERGENCE` warning is pushed only inside `if (aiAndRegexDisagree)` (line
  689). So in the "kept" variant `regexIsGroundedExactMatch` is false.
- The main specs pin the old kept-variant text in
  `openspec/specs/intent-divergence-corroboration/spec.md` (scenario "Location divergence
  where AI's location is kept", under "Reconciliation warning messages call the non-AI
  path deterministic"). No main spec pins the `LOCATION_NOT_GROUNDED` message:
  `ai-fuzzy-match-confidence-gate` names the reason and the gating (lines 85, 169-176)
  but not the text.
- Tests that pin or copy the old text:
  `tests/unit/tools/intent-resolution-merge.test.ts:621` (kept variant, through
  `expectDeterministicWording`, which also asserts `/deterministic/i` and not `/regex/i`)
  and `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts:438` (a
  hand-copied `LOCATION_NOT_GROUNDED` fixture). Integration tests that read these reasons
  (`intent-edge-cases-1`, `intent-resolution-1`, `intent-resolution-6`,
  `intent-resolution-location-type`) match on `reason`, not message text, so none of them
  can prove that the new text reaches the public REST/MCP response; D7 adds one that does.
- Integration files are registered in `BATCH_INTENT` in
  `tests/integration/infrastructure/run-integration-tests.sh` (CI's `intent-resolution`
  job runs `--batch intent`, `.github/workflows/ci.yml`), and `npm run audit:test-coverage`
  (`scripts/audit-integration-test-coverage.sh`, wired into CI) fails on an unregistered
  file; `docs/integration-test-coverage.md` lists the files per batch.
- The audit trail persists the full `warnings[]` array, message text included
  (`buildResolutionAuditData`, line 3672), so rows already written keep the old text.
- Docs: `docs/nlp-natural-language-guide.md:71` calls `LOCATION_DIVERGENCE` an
  "informational warning" (wrong: it gates); `:109` is a captured live response holding
  the old `LOCATION_NOT_GROUNDED` text, with a note at `:112` about edits made after the
  capture; `:125` explains the gate only for the `DETERMINISTIC_PATH_FAILED` plus
  `LOCATION_NOT_GROUNDED` (AI-only) variant.
- Engram #2735 and #2751 record the gate as intentional (AI-only writes are gated by
  location grounding and by the `AI_ONLY_UNCORROBORATED` provenance backstop). This
  change does not touch them.

## Goals / Non-Goals

**Goals:**
- A caller who reads the warnings on a misspelled-location result can tell that dispatch
  is withheld, that the location could not be verified deterministically, and what to do.
- The two messages use the project's current vocabulary and are pinned by tests and by
  spec requirements so they cannot silently drift.
- The guide stops contradicting the code about `LOCATION_DIVERGENCE`, explains the
  misspelled-location variant of the gate, and its sample is real output.

**Non-Goals:**
- No change to any warning `reason`, `code` or `httpStatus`, to when a warning is
  emitted, to dispatch gating, to the override mechanism, or to any interpolated value.
- No change to `AI_ONLY_UNCORROBORATED` or `DOMAIN_AMBIGUITY_DIVERGENCE`, which share the
  "Use override:true to dispatch anyway." tail. Aligning them is a follow-up.
- No change to logger text, code comments, identifiers or the `resolution_path` values.
- No edit to `examples/knowledgebase/im` (separate repo and PR process; it quotes neither
  message).
- No rewrite of historical records: archived OpenSpec changes, `prds/done/`,
  `docs/CHANGELOG.md`, existing changelog fragments.

## Decisions

**D1. `LOCATION_NOT_GROUNDED` does not say "reasoned by the AI".** The warning fires on
any non-`grounded` status (see Context), so a deterministic-only result with an
unverified location, or one where both paths agree on it, carries it too. Attributing it
to the AI would be false there. The AI step, when there was one, is already reported by
`AI_SEMANTICALLY_REASONED`, so the three warnings together tell the whole story without
this one repeating it. Alternative rejected: a conditional message that names the AI only
when the AI path ran. It would need the merge branch passed into
`applyLocationGroundingWarning` and gives two texts to pin for little gain.

**D2. "deterministically" in `LOCATION_NOT_GROUNDED`.** The grounding status that the
warning reads is the deterministic path's determination (Context, lines 662-664), and
"deterministic" is the vocabulary the project settled on (PR #170). The phrase says what
kind of verification is missing without naming an implementation detail.

**D3. The kept-variant clause "that it could not verify against knowledge base aliases"
is always true.** In the kept branch the deterministic value is not a grounded exact match
(`shouldOverride` is false while the two disagree, so `regexIsGroundedExactMatch` is
false), so the deterministic path did not verify it. The claim follows from the code
rather than from an assumption, and is pinned by a unit test (task 3.3) that asserts a
grounded deterministic location is never the one reported as unverifiable in the kept
message. If the override rule ever changes so a grounded value can sit beside a kept AI
value, that test fails and the clause must be revisited. It is deliberately not a spec
scenario: the invariant is a property of the override rule, not part of the response
contract, and the MODIFIED requirement keeps exactly the main spec's scenario titles so
that archiving does not silently widen the main spec (design review CR-002).
"independently" is dropped from "independently computed" because the added clause now
carries the point that the two values are not equally trustworthy.

**D4. Vocabulary: never "corrected".** An AI reading of a misspelling is "semantically
reasoned" (the warning reason `AI_SEMANTICALLY_REASONED` and its message, and the guide
at `:119` and `:124`), because nothing verifies it against the knowledge base. "Corrected"
is the wording the project moved away from (the former `INPUT_TYPO_CORRECTED`). Neither new
message uses it, and neither uses "regex".

**D5. Sibling override-hint warnings are out of scope.** `AI_ONLY_UNCORROBORATED` and
`DOMAIN_AMBIGUITY_DIVERGENCE` have the same gap, but they are separate gating paths with
their own tests (`intent-resolution-ai-only-dispatch-gate.test.ts:666-667`,
`intent-resolution-merge.test.ts:1660,1675`) and a separate spec scenario. Widening now
would triple the blast radius of a wording change; it is recorded as a follow-up.

**D6. Docs: fix the contradiction and re-capture the live sample.** Line 71 drops
"informational", line 125 states why dispatch is withheld and covers the divergence
variant, and the sample at `:109` is re-captured on the dev cluster after the code
change is deployed, because `docs/CLAUDE.md` requires execute-then-document. The prose
edits do not depend on the code and can be done in parallel with it; the sample edit
cannot.

**D7. A scoped integration test is written first (design review CR-001).** The repo's TDD
rule requires a new or updated integration test, with positive and negative cases, before a
behavior-changing implementation, and the existing reason-only integration files cannot show
that the new text reaches the public response. So a new file,
`tests/integration/tools/intent-resolution-location-gate-messages.test.ts`, is written first
(owner: tester) and confirmed RED against the unchanged code, then GREEN after the change. It
follows `tests/integration/CLAUDE.md` and posts to the public resolution endpoint the way
`intent-resolution-location-type.test.ts` does. Cases:
- positive: a misspelled-location load-balancer write (for example `spin up LB in Sydni DC`)
  carries `LOCATION_NOT_GROUNDED` whose `message` equals the new template built from the
  returned `constraints.locationId`, contains "deterministically", and contains neither
  "regex" nor the word "AI", with `dispatch.ready` false and no confirmation token;
- negative: a grounded location (`spin up LB in Sydney DC`) carries no `LOCATION_NOT_GROUNDED`
  and no `LOCATION_DIVERGENCE`, and is dispatch-ready with a token (resolve only; nothing is
  dispatched);
- deterministic-only and agreeing-path cases, which D1 relies on, are added where the
  harness can construct them; where it cannot, the test file header says so and the case is
  covered at unit level (task 3.2) only.
Because the AI path is nondeterministic, an input is admitted to the file only if it returned
the same set of warning reasons on five consecutive resolve-only runs; and the kept-variant
`LOCATION_DIVERGENCE` text is asserted in the integration file only if a stable input
reaches that branch, otherwise it stays unit-level (task 3.1). The file is registered by
adding it to `BATCH_INTENT` in `run-integration-tests.sh` (so CI's `--batch intent` job runs
it) and to `docs/integration-test-coverage.md`, and `npm run audit:test-coverage` must pass.
Alternative rejected: add message assertions to existing files. They are owned by other
features and run with different KB ingests; a dedicated file keeps RED/GREEN scoped to one
`--file` run.

## Risks / Trade-offs

- [Consumers that match on message text break] -> The gate and every documented
  consumer key on `reason`; the change is marked **BREAKING** with a `breaking`
  changelog fragment that says to match on `reason`. Audit rows already written keep the
  old text and are not migrated.
- ["dispatch is withheld" becomes untrue if the gate changes later] -> The new
  requirement's "Reason, code and gating are unchanged" scenario pins message and gate
  together, so a gating change has to revisit the message.
- [The kept-variant clause rests on a code invariant] -> D3: pinned by a unit test, not
  assumed.
- [An AI-dependent integration case is flaky] -> D7: an input is admitted only after five
  identical resolve-only runs, and any failure is reproduced in isolation (`--test`) before it
  is called a flake.
- [The new file lands in a batch another open change is reshaping] -> `speed-up-ai-integration-jobs`
  discusses the `intent` shard, so whichever change merges second rebases the `BATCH_INTENT` line
  and re-runs `npm run audit:test-coverage`.
- [The live sample depends on AI behavior and may not reproduce the same warnings] ->
  Capture once, record the date and what was actually returned, and describe only what
  the capture shows; do not edit the output by hand.
- [Parallel agents editing one worktree] -> Disjoint file ownership per agent, staging
  by the main session only (see tasks.md).

## Migration Plan

No migration. Deploying the change alters only response text. Rolling back is a revert;
nothing persists in the new format except audit rows written while it is deployed, and
those are plain JSON strings.

## Open Questions

None for this change. Follow-up: whether to give `AI_ONLY_UNCORROBORATED` and
`DOMAIN_AMBIGUITY_DIVERGENCE` the same "dispatch is withheld" treatment (D5).
