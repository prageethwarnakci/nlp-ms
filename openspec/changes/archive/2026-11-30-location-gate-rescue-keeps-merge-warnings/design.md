## Context

See proposal.md for why. Current behaviour, all at `main` = `bfa91354` (line numbers move once the change
lands).

**The rescue today**

- `handleResolveIntentTool` reads the caller's `submit` (`src/tools/intent-resolution.ts:3807`), calls
  `doIntentResolution` with it (`:3814`) and then `applyLocationGate(result, intent, logger, requestId)`
  (`:3817`). The caller's `submit` is not passed to the gate.
- `applyLocationGate` (`:3729-3756`) returns `result` unchanged unless all of these hold: the result is
  unresolved (`:3736`), its `errors` contain `CONFIDENCE_TOO_LOW` (`:3737`), its
  `entityConfidence.location` is exactly `0` (`:3746`, deliberately numeric; the comment at `:3738-3745`
  explains why), and `extractLocationPhrase(intent)` finds a phrase (`:3748-3749`). Then it takes
  `submit` from the AI's own JSON, `(result.requestBody)?.submit ?? true` (`:3754`), and returns
  `intentRegexResolution(intent, submit, logger, requestId)` (`:3755`) as the new result, with nothing
  applied to it.
- Where the result the gate receives comes from. In production the AI path ran, so it is the object the
  merge returned: the AI's own unresolved object from the both-failed branch, after the merge's backfills
  of `refinementNeeded`, `guidance`, `errors` and `operation` (`:1801-1821`, returned at `:1822`), or the
  ambiguity hard-block copy of it (`:1684`, `:1757`). The deterministic path cannot produce a result that
  satisfies the trigger: `intentRegexResolution` writes `entityConfidence.location` as `0` only when it
  extracted no location phrase (`:3622`), and it returns `LOCATION_NOT_PROVIDED` before that point when
  there is none (`:3475-3477`), so a deterministic `CONFIDENCE_TOO_LOW` always has a location confidence of
  `0.85` or `1.0`. The `0` the gate keys on is therefore always the AI's own self-report.
- The rescue is pinned: `tests/unit/tools/intent-resolution-reasoning-status.test.ts:326-337` (the first
  deterministic pass finds nothing, the AI refuses on confidence with no location, the re-run resolves and
  grounds Sydney). The handler re-takes the deterministic snapshot of the reasoning summary from the
  replacement (`:3818-3822`).

**What the normal merge does that the rescue skips**

- `mergeAIandRegexResults` (`:2086-2100`) runs `mergeAIandRegexResultsInner` and then, on whatever it
  returns, `applyLocationGroundingWarning` (`:2097`; defined at `:2013-2036`: for a resolved write whose
  `entityConfidence.locationStatus` is not `grounded` it pushes the gating `LOCATION_NOT_GROUNDED`) and
  `applyAiOnlyProvenanceWarning` (`:2098`).
- For (AI unresolved, deterministic resolved) the inner merge returns the deterministic result with an
  `AI_PATH_FAILED` warning (`:1851-1861`). The message interpolates `aiResult.errors?.[0]?.reason`
  (`:1857`): AI-written, unbounded text.
- The two fallbacks in `doIntentResolution` that do not reach the merge apply the grounding check themselves
  (`:2255`, `:2281`) for the same reason. The rescue is the only deterministic-result return that applies
  nothing.
- `submit`: the deterministic path computes `effectiveSubmit = submit !== undefined ? submit :
  !nlpRequestsDraft` (`:3648`) and writes it to `requestBody.submit` (`:3678`). When both paths resolve,
  `reconcileDraftFromRegex` (`:688`) takes it from the deterministic result, so the AI cannot flip it. The
  rescue passes the AI's value, defaulting to `true`, so neither the caller's value nor the query's draft
  wording is honoured.

**Why it matters, in the dispatch decision.** `dispatch.ready` is false when the result carries a warning in
`DISPATCH_GATING_WARNING_REASONS` (`:983-1000`), `LOCATION_NOT_GROUNDED` among them. The rescue is the one
path that returns a resolved write with an unverified location and no such warning, so it is dispatch-ready
with a confirmation token. The existing integration test
`tests/integration/tools/intent-resolution-6.test.ts:94-145` ("invalid location flows through but is gated")
asserts the opposite outcome for the same kind of location, which is the behaviour this change makes the
rescue share.

**Probe, by execution.** A throwaway handler-level test with the harness of
`tests/unit/tools/helpers/reasoning-summary-harness.ts` (a stubbed AI loop, a mocked knowledge base,
`installKb({ emptyPasses: 1 })` so that the first deterministic pass finds nothing): for
`create surgical slice in Atlantis`, caller `submit:false`, an AI answer
`{ resolved: false, errors: [CONFIDENCE_TOO_LOW], entityConfidence: { location: 0, ... } }`, the result was
`resolved: true`, warnings `[DETERMINISTIC_PATH_PARTIAL]`, `requestBody.submit: true`, and `dispatch.ready`
true with a token. The control, the same AI error with `location: 1` (the gate does not fire) and a healthy
knowledge base, gave warnings `[AI_PATH_FAILED, LOCATION_NOT_GROUNDED, DETERMINISTIC_PATH_PARTIAL]`,
`dispatch.ready` false and `submit: false`. Both outcomes are now the first and second test of
`tests/unit/tools/intent-resolution-location-gate-rescue.test.ts`.

## Goals / Non-Goals

**Goals:**
- A rescued result carries the same warnings, and the same dispatch decision, as the normal merge of the
  same two results: `LOCATION_NOT_GROUNDED` when the location is not grounded, `AI_PATH_FAILED` because the
  AI path failed.
- `requestBody.submit` of a rescued result is the caller's value, or the query's draft inference when the
  caller sent none; never the AI's.
- The legitimate rescue (a grounded location, a transient first failure) resolves and dispatches as before.
- The `AI_PATH_FAILED` message built from an unresolved AI result carries no AI-written text.

**Non-Goals:**
- Changing the gate's trigger or removing the rescue (D4).
- Validating the AI's `CONFIDENCE_TOO_LOW` / `location: 0` against deterministic facts (D5, follow-up).
- Changing what a re-run that does not resolve returns (D2).
- The two other `AI_PATH_FAILED` messages, built from a rejected or failed provider call (`:2248-2253`,
  `:2274-2279`; D3).
- Any response field added or removed, any warning reason renamed, any change to
  `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, the REST shapes, `DISPATCH_GATING_WARNING_REASONS` or `prompts/`.

## Decisions

**D1. Run the pair through the merge, and pass the caller's `submit`.** When the re-run resolves, the gate
returns `mergeAIandRegexResults(result, rerun, logger, requestId, undefined, undefined, intent)`: the gate's
input is the AI's unresolved result and the re-run is the deterministic result, which is exactly the pair
the merge handles in "AI failed, deterministic resolved" (`:1851-1861`), so the grounding warning, the
provenance check and `AI_PATH_FAILED` follow from the one function that owns them, and a post-processing step
added to the merge later reaches the rescue without anyone remembering it. The gate takes the caller's
`submit` as a new parameter (the handler already has it at `:3807`) and passes it to the re-run. Alternatives:
- *Apply the two steps explicitly on the replacement* (`pushWarning(AI_PATH_FAILED)` plus
  `applyLocationGroundingWarning`). Smaller diff, and it is what the two fallbacks at `:2255` and `:2281`
  do. Rejected for the rescue: it is the duplication that caused the gap (the merge wrapper gained
  `applyAiOnlyProvenanceWarning` and the rescue did not), and it would not carry over the merge's
  ambiguity handling (below).
- *Move the rescue into `doIntentResolution`, before the merge.* Rejected: it needs the reasoning snapshot
  and the audit path to be re-ordered in a function other in-flight changes edit, for no behavioural gain.
- *Remove the rescue.* Rejected: it is intentional, a unit test pins it, and a transient first failure is
  the case it exists for.

What the merge gives the pair. The AI side is unresolved (the gate returns early otherwise, `:3736`), so
the merge takes one of two branches. (a) Neither side ambiguous (the usual case): "AI failed, deterministic
resolved", which returns the re-run with `AI_PATH_FAILED`, and the wrapper adds `LOCATION_NOT_GROUNDED` for an
ungrounded write. (b) The AI side flagged ambiguity (the AI's answer can carry `ambiguous: true` alongside
`CONFIDENCE_TOO_LOW`, and the first merge preserved it as a refinement): the merge's existing "exactly one path
ambiguous, the other resolved" branch (`:1616-1685`) returns the re-run with `ambiguous: true`, the candidates
and the gating `DOMAIN_AMBIGUITY_DIVERGENCE`. Today the rescue discards the ambiguity and returns a
dispatch-ready result; with the merge the ambiguity is kept and dispatch is withheld, as it would have been
had the first deterministic run not failed. That is a behaviour change beyond the two the proposal names, in
the same direction (the rescue stops being more permissive than the normal flow) and not pinned by any test
(`grep` of `tests/unit` and `tests/integration` for the gate with an ambiguous AI answer finds none); it is
covered by a unit test and listed under Risks.

The merge needs the AI-side reconciliation inputs only when both sides resolved (`accessTechAliases`,
`locationSemantics`, `accessTechExclusions`, used from `:1863` on), which this pair never is, so the gate
passes none. It passes `intent` for the signature's sake.

**D2. A re-run that does not resolve is returned as it is today.** The merge's "both failed" branch returns
the AI's failure (or the deterministic one when the AI failure is infrastructure-only, `:1776-1790`), which
would replace a specific deterministic reason (for example `KB_UNAVAILABLE`, `SPEC_NOT_FOUND`) with the AI's
`CONFIDENCE_TOO_LOW` that the gate has just second-guessed. Nothing in the required outcomes asks for that,
and it would change the response of a case no one reported; the unit test
"a re-run that fails too returns the re-run's failure" pins today's behaviour. Alternative: always merge.
Rejected for that reason; it is a different change if wanted.

**D3. The `AI_PATH_FAILED` message names the reason only from a fixed set.** A new module-level set of seven
reasons the service knows, and a small helper: the message reads `AI resolution failed (<reason>); ...` when
`errors[0].reason` is a string that is exactly one of `PARSE_FAILURE`, `INCOMPLETE_AI_RESPONSE`,
`RESOLUTION_FAILED` (the service's own AI-failure reasons; the last is the third member of the existing
infrastructure set at `:1776`), `CONFIDENCE_TOO_LOW`, `LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND` (the reasons
the prompt tells the AI to write, `prompts/intent-resolution.md:74`, `:319`, `:338`) and `KB_UNAVAILABLE` (the
deterministic reason the merge copies into an AI failure that carried none, `:1810-1812`), and
`unknown reason` otherwise (the text the message already uses when there is no entry, `:1857`). Every message
the service produces today for a real failure is therefore unchanged, word for word, and the spec scenario,
the captured sample in `docs/nlp-dev-cluster-commands.md:1422` and the unit pin at
`tests/unit/tools/intent-resolution-merge.test.ts:327` stay true. Matching is an exact string match: a
different letter case, padding or a suffix is `unknown reason`. A non-string reason is `unknown reason` too
(the merge is exported and unit-tested with hand-built results). The text that is interpolated is always the
set's own literal, never a character of the AI's string. Alternatives:
- *Fixed text with no reason* (`AI resolution failed; this result is from the deterministic path only.`).
  Simplest, and nothing could ever leak. Rejected: it drops the one diagnostic a caller has for why the AI
  path failed (`PARSE_FAILURE` and `INCOMPLETE_AI_RESPONSE` are what an operator looks for), rewords a
  message that a scenario, a unit test and a captured doc sample pin, and buys nothing the set does not.
- *Truncate and strip the AI's reason.* Rejected: it still carries AI-chosen text into a service message,
  which is what PR #220 ruled out; no length or character filter makes free text safe to interpolate.
- *Hoist `AI_INFRASTRUCTURE_REASONS` (`:1776`) and reuse it.* It holds three of the seven, so the set would
  still be new; hoisting would also move a line in a function other in-flight changes edit. Left alone.

The other two messages (`:2248-2253` and `:2274-2279`) interpolate a provider's error text
(`aiSettled.reason.message`, the loop's `finalMessage`), not text the model wrote. They are left alone:
`tests/integration/tools/helpers/ai-path-guard.ts` quotes that text and a CI step greps it for
`Error during investigation|API error:|sampling error` to decide whether to re-run a failed file once, so
changing it would silently stop that re-run.

**D4. The gate's trigger does not change.** The four conditions at `:3736-3749` stay as they are, and so does
the log line the gate writes. One consequence worth stating: the rescue still fires on an AI-written trigger.
After this change what it returns for a forged trigger is a deterministic result with the merge's gating and
its `AI_PATH_FAILED` flag, so a forged trigger can no longer produce a dispatch-ready ungrounded write.

**D5. The trigger is not validated against deterministic facts here.** The AI's `CONFIDENCE_TOO_LOW` and
`location: 0` are unverified AI output that decides whether a deterministic re-run replaces the result
(`docs/analysis/intent-resolution-pipeline.md` already records this under the open consequences of the trust
boundary). Checking it, for example by requiring that the first deterministic run actually failed, would
close the transient-versus-forged question but would also change when the rescue fires, which the
requirements keep fixed. A follow-up: record it, do not do it here.

## Risks / Trade-offs

- [The rescue now returns a gated result where it returned a dispatch-ready one, for an ungrounded location]
  -> That is the intent of the change and the behaviour of every other ungrounded write; `override:true`
  dispatches it. The grounded rescue stays dispatch-ready (unit test). The existing integration test that
  asserts the gated behaviour for an ungrounded location (`intent-resolution-6.test.ts:94-145`) agrees with
  the new outcome; no integration assertion reads the old one (checked by `grep` over `dispatch.ready`,
  `warnings`, `submit` and the location gate in `tests/integration/`).
- [A rescued result now carries `AI_PATH_FAILED`, a non-gating warning, so `warnings` is no longer empty for
  the grounded rescue] -> It is not in `DISPATCH_GATING_WARNING_REASONS`, the grounded rescue stays
  dispatch-ready with a token, and the warning is true: the AI path did fail. A caller that treats any
  warning as an error already has to cope with the same warning on every first-run fallback.
- [An ambiguous AI side that used to be discarded by the rescue is now preserved (D1 b)] -> Same direction as
  the fix, covered by a unit test, and reachable only when the AI marks `ambiguous` together with a
  confidence error and a `location` of 0 while the first deterministic run fails; if that turns out to be
  wrong for a real flow it is a one-line change to merge only the unambiguous case.
- [In the ambiguous-AI case the rescue now reaches the merge's `DOMAIN_AMBIGUITY_DIVERGENCE` message, which
  names the competing services from the AI's own `candidates[].serviceType` (`:1677`, shape-checked as a
  non-empty string, not bounded or checked against a set)] -> That is existing behaviour of the normal merge
  for the same pair, not something this change adds to the merge; what changes is that the rescue can now
  reach it. The alternative, skipping the merge when the AI side is ambiguous, would keep the old rescue's
  dispatch-ready result for that case and contradicts the requirement that the rescue equals the normal
  flow, so it is not taken. The message is not part of this change's scope (it concerns the divergence
  warnings' interpolations, not the `AI_PATH_FAILED` message); listed under Open Questions as a follow-up.
- [`submit` for an omitted caller value now follows the draft wording of the query] -> That is what the first
  deterministic run, the fallbacks and the both-resolved merge already do; the old value (`true` unless the
  AI said otherwise) was the outlier.
- [The fixed set of reasons drifts: the service starts writing a new AI-failure reason that is not in it] ->
  The message degrades to `unknown reason`, which is the pre-existing fallback and leaks nothing. A reason
  added later is one line in the set; a unit test pins that the two reasons the service writes itself
  (`PARSE_FAILURE` from `parseAIResponse`, `INCOMPLETE_AI_RESPONSE` from `validateAIResolvedResult`) are in it.
- [Merge conflicts with other in-flight changes to `src/tools/intent-resolution.ts`] -> The diff touches
  `applyLocationGate`, one line of its call site, one new constant and helper beside
  `dispatchWithheldSentence`, and one message line in the merge; it does not move any existing line.

## Migration Plan

No migration. Behaviour only; nothing is persisted that is not already: the audit row stores the result's
`warnings` and `errors` as they are, so rows written after the change for a rescued result carry the two
extra warnings. Rollback is a revert of the PR; no data depends on it.

## Open Questions

- Should the rescue fire only when the first deterministic run really failed (D5)? It would tell a transient
  failure from an AI-written trigger. Left for the owner; it changes when the rescue fires.
- The `DOMAIN_AMBIGUITY_DIVERGENCE` message interpolates the AI's candidate service types (`:1677`) in the
  normal merge already, and the rescue now reaches it in the ambiguous-AI case (Risks). Should those names be
  replaced by the deterministic side's, or checked against the knowledge base's service types, as the
  `AI_PATH_FAILED` reason is here? A separate change; not done here.
- The two other `AI_PATH_FAILED` messages and the log lines at `:1783` and `:1803` carry unbounded text
  (a provider error, and the AI's reasons as a log field). They are provider and operator text, not
  AI-written message text, so they are outside what PR #220 ruled out, but the owner may want them bounded
  too. Not changed here.
- The gate logs the extracted location phrase (`'Post-resolution location gate: ...'`, `phrase`), which is
  query text, as the handler's first log line already logs the whole intent. Existing behaviour, unchanged by
  this change.
- The gate runs on the untrimmed `intent`, while the first deterministic run ran on the trimmed one
  (`:2184`, `:2231`). A leading or trailing space cannot change the extracted phrase, so it is not a
  difference in outcome; noted only because the re-run could use the trimmed text.
