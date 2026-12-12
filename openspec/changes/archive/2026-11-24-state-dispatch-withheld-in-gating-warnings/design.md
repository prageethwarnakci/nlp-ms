## Context

See proposal.md - Why. Current state (paths and line numbers on main at 9b3482ff; each was read at
that revision):

- `DISPATCH_GATING_WARNING_REASONS` (`src/tools/intent-resolution.ts:898-906`) lists eight reasons:
  `OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`, `PREFERENCE_DIVERGENCE`, `TARGETS_DIVERGENCE`,
  `CONSTRAINTS_DIVERGENCE`, `LOCATION_NOT_GROUNDED`, `DOMAIN_AMBIGUITY_DIVERGENCE` and
  `AI_ONLY_UNCORROBORATED`. The dispatch calculation reads `reason` only, and any one of them makes
  `dispatch.ready` false and withholds the confirmation token (`:3853-3887`;
  `mergeAIandRegexResults` has one production caller, `:2184`). I found no emission that reaches the
  output with `dispatch.ready: true`.
- Current templates (each says nothing about dispatch except `LOCATION_NOT_GROUNDED`):

  | Reason | Lines | Current text |
  |---|---|---|
  | `LOCATION_DIVERGENCE`, replaced | `:694` | `AI and deterministic resolution disagreed on location; the deterministic location ("<det>") was used instead of AI's ("<AI>").` |
  | `LOCATION_DIVERGENCE`, kept | `:695` | `... AI's value was kept ("<AI>"), but the deterministic path computed a different value ("<det>") that it could not verify against knowledge base aliases.` |
  | `OPERATION_DIVERGENCE` | `:1898` (raw push at `:1895-1900`) | `AI and deterministic operations differ. AI operation returned as authoritative.` |
  | `TARGETS_DIVERGENCE` | `:860` | `AI and deterministic resolution disagreed on targets (<fields>). AI values returned as authoritative.` |
  | `CONSTRAINTS_DIVERGENCE` | `:941` | the same with `constraints` |
  | `PREFERENCE_DIVERGENCE`, excluded | `:1117-1122` | `AI's preferredAccessTechnology ("<v>") names a technology excluded from <serviceType>'s enum by the intent text — it was removed.` (the only variant without the word "deterministic") |
  | `PREFERENCE_DIVERGENCE`, both valid | `:1147-1152` | `AI and deterministic resolution disagreed on preferredAccessTechnology (both valid for <st>); AI's value ("<ai>") was kept (soft preference), but the deterministic path independently computed "<rx>".` |
  | `PREFERENCE_DIVERGENCE`, AI invalid | `:1168-1173` | `AI's preferredAccessTechnology ("<ai>") is not valid for <st>; the deterministic path's value ("<rx>") was used instead.` |
  | `PREFERENCE_DIVERGENCE`, no fallback | `:1195-1200` | `... is not valid for <st> and the deterministic path had no fallback value — it was removed.` |
  | `DOMAIN_AMBIGUITY_DIVERGENCE` | `:1590-1595` | `<AI or Deterministic resolution> flagged competing services (<svcs>), but <deterministic resolution or AI> resolved confidently to "<svc>". Use override:true to dispatch anyway.` |
  | `LOCATION_NOT_GROUNDED` | `:1945` | `Location "<id>" was resolved but could not be verified deterministically against knowledge base aliases, so dispatch is withheld. Confirm the location, then use override:true to dispatch.` (says it, with an unqualified override instruction) |
  | `AI_ONLY_UNCORROBORATED` | `:1983-1988` | `This write was resolved by the AI path alone; the deterministic path failed (<reason>) and nothing corroborates the result. Use override:true to dispatch anyway.` |

- Conditions: `OPERATION_DIVERGENCE` when both paths resolved and the operation names differ and are
  not a same-class read or destructive pair (`:1825`, `:1855-1862`); `TARGETS` and `CONSTRAINTS`
  when both resolved and a compared field differs (`:1802-1803`); all four `PREFERENCE` variants come
  from `reconcilePreferencesFromRegex`, called once at `:1797` in the both-resolved branch;
  `DOMAIN_AMBIGUITY_DIVERGENCE` when exactly one path is ambiguous and the other resolved
  (`:1525-1528`); `AI_ONLY_UNCORROBORATED` when the result is resolved, an AI result exists, the
  deterministic path did not resolve, the result is not exempt and no gating warning is present yet
  (`applyAiOnlyProvenanceWarning`, `:1969-1996`). `LOCATION_NOT_GROUNDED` is not raised for a read
  or destructive operation (`:1938-1939`), so `LOCATION_DIVERGENCE` can be the only gate.
- `dispatchIntent` refuses `override:true` (`OVERRIDE_NOT_ALLOWED`) when `operation.confidence` is
  0.0 or `operation.candidates` is non-empty (`src/tools/dispatch-intent.ts:233-259`), and a
  `DOMAIN_AMBIGUITY_DIVERGENCE` result can carry such an operation.
- Tests that pin or copy these texts: exact pins through `expectDeterministicWording`
  (`tests/unit/tools/intent-resolution-merge.test.ts:92-97`, which also requires `/deterministic/i`
  and forbids `/regex/i`) at `:429` (operation), `:531` and `:636` (location), `:1184` and `:1191`
  (targets, uncorroborated), `:1270` and `:1277` (constraints), `:1385`, `:1398`, `:1439`
  (preference, three variants), `:1731`, `:1746` (domain); the excluded preference variant has only
  `toContain('excluded')` at `:1545`; `AI_ONLY_UNCORROBORATED` has only substring pins
  (`intent-resolution-ai-only-dispatch-gate.test.ts:665-667`, `:822`); a hand-written domain fixture
  is at `dispatch-intent-override.test.ts:445`. No integration test pins any of these messages
  (`domain-ambiguity-override-gate.test.ts:95` checks the reason only).
- Specs: `intent-divergence-corroboration` pins the texts in the requirement "Reconciliation warning
  messages call the non-AI path deterministic" (scenarios Targets and constraints, Preferred access
  technology (three variants), Competing-services, Operation, and the two location scenarios);
  `ai-fuzzy-match-confidence-gate` describes the `AI_ONLY_UNCORROBORATED` message only in prose.
- Docs: the guide's `DOMAIN_AMBIGUITY_DIVERGENCE` sample (`docs/nlp-natural-language-guide.md:203-218`)
  is hand-written, not captured; "corrected"/"typo correction" appears at `:69`, `:71`, `:74` and
  `:235`; `docs/nlp-dev-cluster-commands.md:1440` says "the regex-only result was substituted".
- No other open change touches these messages; `fix-empty-preferences-passthrough` edits
  `stripUnknownIntentBodyFields` in the same file and only shifts line numbers.
- `examples/knowledgebase/im` quotes none of these messages (it names three reasons in prose only).

## Goals / Non-Goals

**Goals:**
- Every reason that gates dispatch by itself says that dispatch is withheld and what to confirm, so
  no gating warning depends on a neighbour to explain the result.
- One shared sentence, so the family cannot drift.
- The vocabulary is "semantically reasoned" and "deterministic" in the guide and the main specs.

**Non-Goals:** see proposal.md.

## Decisions

**D1. One closing sentence from one helper.** The sentence is `Dispatch is withheld. Confirm the
<thing>, then use override:true to dispatch if the operation allows an override.` built by a small
function `dispatchWithheldSentence(thing)` in `src/tools/intent-resolution.ts`, appended to the
existing text. `<thing>` is the noun a caller actually has to check: `location`, `operation`,
`targets`, `constraints`, `preference`, `service`, `result`. The "deterministic" and "regex" rules
of `expectDeterministicWording` still hold; the sentence adds neither, and it contains no "AI", so the
`LOCATION_NOT_GROUNDED` rule against naming the AI still holds too. Alternative rejected: a
different sentence per reason. It would be ten more strings to keep consistent and to pin.

**D2. All eight reasons, including `LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED`.** The
approved scope was the six reasons the follow-up named. Reading the gate shows `LOCATION_DIVERGENCE`
is also a sole gate (its replaced variant whenever the deterministic location is grounded, and both
variants for read or destructive operations, where `LOCATION_NOT_GROUNDED` is not raised), and the
earlier change left it relying on that neighbour; the invariant "every gating warning says so" is
only true with it included, at the cost of two strings. The design review (CR-001) then showed the
override instruction is itself inaccurate in a corner (D3), and the merged `LOCATION_NOT_GROUNDED`
text has the same imperative, so it joins the family: reworded a second time into the same
two-sentence form so all eight messages end identically and one invariant test covers them. When
`LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED` appear together (the misspelled-location case)
both end with the sentence; that repetition is accepted because each warning must stand alone.

**D3. The override instruction is qualified, because it can be false.** `dispatchIntent` rejects
`override:true` with `OVERRIDE_NOT_ALLOWED` when `operation.confidence` is 0.0 or
`operation.candidates` is non-empty (`src/tools/dispatch-intent.ts:233-259`), and plain dispatch of a
not-ready result answers `DISPATCH_NOT_READY` ("out-of-scope or read-only") without mentioning
override (`:263-275`). A confidently resolved but verbless intent reaches `operation.operation:
'unknown'` with confidence 0.0 (`classifyOperation`'s sentinel, `operation-classifier.ts:225, 356`)
while carrying `DOMAIN_AMBIGUITY_DIVERGENCE`, which the code comment at `intent-resolution.ts:3764-3780`
describes as legitimate. So an unqualified "use override:true to dispatch" is wrong there, and
the same corner exists for the other seven reasons whenever the final operation is unresolved or
ambiguous. The owner chose the smallest honest fix: the sentence ends "if the operation allows an
override", which is true everywhere and needs no per-site operation plumbing. Alternatives rejected:
a conditional tail computed from the final operation (a second text per message, and the
operation can change after a warning is built), and dropping the override instruction (it is the
useful part when it is accurate). `DISPATCH_NOT_READY`'s own text is not changed here.

**D4. Keep the existing first sentences.** "AI values returned as authoritative" still describes
which values the result carries, and the new sentence follows it directly. Rewording the first
sentence would change more pinned text for no added information.

**D5. All four `PREFERENCE_DIVERGENCE` variants get the sentence.** Every variant gates dispatch
(the gate keys on `reason`), including the "soft preference" variant that keeps AI's value and the
variants where the bad value was already removed or replaced. Saying so is accurate. Whether a soft
preference should gate dispatch at all is a gate question, not a wording one, and is not decided
here.

**D6. Spec shape.** In `intent-divergence-corroboration` the requirement "Reconciliation warning
messages call the non-AI path deterministic" is MODIFIED: the scenarios carry the new full texts,
every scenario title is unchanged (ten), and the excluded preference variant is added as one more
bullet of the existing "Preferred access technology divergence" scenario instead of a new scenario.
Its paragraph changes in two ways: "wherever it names that path" (the excluded variant names no
path, which the old "SHALL name" did not allow, and the unit test already treated differently), and
the closing sentence now also excepts the withheld sentence. A new requirement, "Every
dispatch-gating reconciliation warning states that dispatch is withheld", is ADDED with three
scenarios (the sentence per reason, the invariant on `dispatch.ready`, and the sole-gate case). In
`ai-fuzzy-match-confidence-gate` the AI-only requirement is MODIFIED in its prose and gains one
scenario that pins the `AI_ONLY_UNCORROBORATED` text, which today is pinned nowhere in a scenario:
this is a deliberate one-scenario widening of that requirement, stated here because a delta that
changes a scenario set should say so. The requirement "An unverified-location warning states that dispatch is withheld" (added by the
previous change) is MODIFIED so its exact message is the new two-sentence form. Three more
requirements are MODIFIED only to replace "typo correction" and "corrected term" (scenario titles
unchanged); the spec's Purpose line is edited directly at archive.

**D7. Vocabulary scope.** The guide's four places, one integration test title
(`intent-edge-cases-1.test.ts:243`) and the spec requirements change. `prompts/intent-resolution.md`
does not: it is model-facing, already uses "infer"/"semantically reasoned", and a prompt edit would
change AI behavior. The remaining "regex" wording in `docs/analysis/*`, logger text and test titles
is out of scope, as in the earlier rename.

**D8. Tests, first.** Unit: update the ten exact pins; add exact pins for the excluded preference
variant and for `AI_ONLY_UNCORROBORATED`, and update the `LOCATION_NOT_GROUNDED` constants and
fixture; add one table-driven test that emits each of the eight gating reasons through the
existing fixtures and asserts the message matches `/dispatch is withheld/i` and ends with the
expected sentence (the set is spelled out in the test, with a comment pointing at
`DISPATCH_GATING_WARNING_REASONS`, so a new reason added there without a sentence is a conscious
decision); and (design review CR-003) add a readiness matrix that runs every member of that set
through the dispatch calculation (`intent-resolution.ts:3853-3887`, driven the way
`intent-resolution-divergence-gate.test.ts` drives it, which today does not cover preference gating
end to end) and asserts `dispatch.ready` is false with no confirmation token, so the universal claim
in the ADDED requirement is executable. Integration (test first, RED then GREEN): a new file,
`tests/integration/tools/intent-resolution-gating-warning-messages.test.ts`, registered in
`BATCH_INTENT`, with one case per reason for which a frozen input returns identical reasons on five
consecutive resolve-only runs; extend `domain-ambiguity-override-gate.test.ts` for the domain
message where its bounded-retry frozen input exists. Reasons with no stable input stay unit-only and
the file header says which and why; the AI path is nondeterministic and reaching
`PREFERENCE_DIVERGENCE` or `TARGETS_DIVERGENCE` on demand may not be possible.

**D9. The guide samples.** Two samples quote a message that changes: the hand-written
`DOMAIN_AMBIGUITY_DIVERGENCE` sample and the captured `LOCATION_NOT_GROUNDED` sample (about line
105). `docs/CLAUDE.md` (execute-then-document, no hand-edited output) governs both. The
`LOCATION_NOT_GROUNDED` sample is re-captured live on the dev cluster after the change is deployed.
The `DOMAIN` sample is replaced with a live capture only if its frozen input returns the same
reasons on five consecutive resolve-only runs; if none does, the quoted message is NOT edited by
hand: the sample is replaced by prose that describes the response without quoting a message, and the PR
says so (design review CR-002). An exception to the rule would need the owner's explicit approval.

## Risks / Trade-offs

- [Consumers that match on message text break] -> The gate and every documented consumer key on
  `reason`; the change is marked **BREAKING** with a `breaking` changelog fragment that says to
  match on `reason`. Audit rows already written keep the old text and are not migrated.
- ["dispatch is withheld" becomes untrue if the gate changes later] -> The invariant test and the
  ADDED requirement's `dispatch.ready` scenario pin message and gate together, so a gating change has
  to revisit the messages.
- [Twelve strings change and some inputs cannot be reached on demand] -> Exact unit pins cover every
  template; integration covers what is reproducible and the header records what is not.
- [The repeated sentence in the misspelled-location response is noisy] -> Accepted (D2); the
  alternative, making one warning depend on another, is the weakness being removed.
- [The "use override:true" hint is refused for an unresolved or ambiguous operation] -> The sentence
  is qualified "if the operation allows an override" (D3), and the rejection explains itself.
- [Line numbers drift if another change lands in `intent-resolution.ts`] -> Tasks cite template
  text, not only lines, and the tester and coder re-read before editing.
- [`LOCATION_NOT_GROUNDED` is reworded a second time in two days, and change `harden-location-gate-message-test`
  edits the same integration file] -> Called out in the proposal; the integration file's expected text
  is updated here, the two changes are merged one after the other and the second rebases.
- [Another open change edits `run-integration-tests.sh`] -> `speed-up-ai-integration-jobs` reshapes
  the shards; whichever merges second rebases the `BATCH_INTENT` line and re-runs
  `npm run audit:test-coverage`.

## Migration Plan

No migration. Deploying alters only response text. Rolling back is a revert; nothing persists in the
new format except audit rows written while it is deployed, and those are plain JSON strings.

## Open Questions

- Which reasons can be reached with a frozen input (D8): answered by the tester's five-run
  admission in task 2.1; the design's unit-only fallback applies to the rest.
- Whether the soft-preference divergence should gate dispatch at all: out of scope, recorded for a
  separate discussion.
