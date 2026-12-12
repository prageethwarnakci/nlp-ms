## Context

`doIntentResolution` runs the AI tool-loop and `intentRegexResolution`
concurrently, then merges via `mergeAIandRegexResultsInner`
(`src/tools/intent-resolution.ts`). Domain selection (`buildDomainContexts`/
`selectDomainContext`) and the resulting `locationSemanticsRef.current`
(`{locationTypesById, locationGeoScopesById, defaults}`, set at
`src/tools/intent-resolution.ts:2933-2941`) happen before and independently
of `extractLocationPhrase`'s location-phrase extraction — domain matching is
driven by service-type keywords in the intent text, not by whether a
location phrase was found. So when regex fails with `LOCATION_NOT_PROVIDED`
(most commonly: a bare place name with no preposition and not capitalized,
per `extractLocationPhrase`'s Pattern 3, `src/tools/intent-resolution.ts:2669-2722`),
`locationSemantics.defaults` — the domain's KB-parsed
`ResolutionDefaults` (`priority`, `serviceClass`, `maxLatencyMs`,
`minAvailabilityPercent`, `maxJitterMs`, `maxPacketLossPercent`,
`redundancyRequired`, plus location-type fields) — is still available and
correct.

The "only AI succeeded" branch (lines 1552-1574) already uses this pattern
for other fields: it backfills `operation` from regex when AI omitted it,
and calls `applyLocationSemanticsCorrection(aiResult, locationSemantics)`
to fix `locationType`/`geographicScope`. It does not do the equivalent for
`targets`/`constraints`, so an AI response that under-populates those
fields (a real, live-observed LLM instruction-following gap — the prompt at
`prompts/intent-resolution.md:292` has AI author both the flat
`constraints`/`targets` fields and the nested `requestBody` directly, but
the AI doesn't always populate them per the KB defaults it's told to use)
falls through to whatever bare object AI happened to return, with no
correction and no warning.

**Important scope note**: live-reproduced evidence (`"create lb melb"`)
shows two distinct failure shapes, not one. `targets: {}` was a genuine gap
— all four keys entirely absent from AI's JSON. `constraints.serviceClass:
"standard"` (and `priority`/`redundancyRequired`) were *present*,
AI-authored values that happened to be wrong (generic defaults, not the
load-balancer domain's real `premium`/`high`/`true`) — not a gap. Since the
flat `constraints`/`targets` fields are directly AI-authored per the prompt
(not derived by our code from the nested body), there is no reliable way to
distinguish "AI genuinely has no opinion" from "AI's opinion happens to
match a generic default" for a field that's merely *present*. This design
only closes the genuine-gap case (`=== undefined`); a present-but-wrong
value is out of scope here (see proposal.md's Impact section for why, and
the follow-up it points to).

## Goals / Non-Goals

**Goals:**
- Any `targets`/`constraints` field AI left unset (not: any value AI
  supplied, even a low-confidence one) is filled from
  `locationSemantics.defaults` in the "only AI succeeded" branch.
- No new warning: this is a gap-fill against a single known-good source
  (KB defaults), not a disagreement between two independently-computed
  values — matches the existing warning-free precedent for the
  `operation`/location-semantics backfills in the same branch.

**Non-Goals:**
- Not changing `extractLocationPhrase`'s capitalization requirement — that
  heuristic is a deliberate, documented tradeoff against false-positive
  location matches on common lowercase words, out of scope here.
- Not changing the "both succeeded" branch's `reconcileTargetsFromRegex`/
  `reconcileConstraintsFromRegex` (PRD #57) or the new `AI_VALUE_UNCORROBORATED`
  warning (PRD #71) — those only apply when regex also succeeded and
  produced a comparable value; this change is specifically for the
  regex-failed-entirely case, where there's nothing to compare against.
- Not overriding a field AI *did* set, even if it looks wrong — that's
  PRD #71's territory (comparison against corroborating sources), not this
  change's (filling genuine gaps).

## Decisions

**Decision: backfill from `locationSemantics.defaults` directly, not from a
synthesized "fake regex result."**
The natural-seeming alternative — construct a dummy `regexResult`-shaped
object from `locationSemantics.defaults` and reuse
`reconcileTargetsFromRegex`/`reconcileConstraintsFromRegex` — was rejected:
those two functions are divergence detectors (they compare and warn), not
backfillers, and reusing them here would need to suppress their warning
logic entirely (since there's no genuine second source to diverge from),
which is more indirection than just filling gaps directly with a small,
dedicated step in the "only AI succeeded" branch.

**Decision: only fill fields that are `undefined` on `aiResult.targets`/
`aiResult.constraints`, using the same per-field gap semantics already
established by `reconcileTargetsFromRegex`/`reconcileConstraintsFromRegex`
("one side omitting a field is a gap to fill, not a disagreement").**
Consistent with the rest of the file's handling of AI omissions — a missing
field is filled, a present field (even one that might later be flagged
uncorroborated by PRD #71's machinery, in the both-succeeded case) is never
silently overwritten by this change.

**Decision: no new warning code.** The existing `REGEX_PATH_FAILED` warning
(pushed a few lines above this backfill point, line 1566-1571) already
tells the caller "this result is from the AI path only" — adding a second
warning specifically about the backfill would be redundant noise for what
is, from the caller's perspective, a quality improvement to that same
AI-only result, not a new kind of problem.

## Risks / Trade-offs

- [Risk] `locationSemantics` can be `undefined` (e.g. no domain resolved at
  all, or a spec-creation/read-class operation with no target defaults
  concept) → Mitigation: guard the backfill step the same way
  `applyLocationSemanticsCorrection` already does (`if (!locationSemantics)
  return;`, line 1277) — no-op when there's nothing to backfill from.
- [Risk] Backfilling could mask a genuine case where the AI intentionally
  left a field blank for a reason not captured by "didn't compute it" →
  Mitigation: none of `targets`/`constraints`' fields have a meaningful
  "intentionally absent" state in this schema (unlike, say, an optional
  preference) — every load-balancer/surgical-slice/etc. intent has a
  resolvable default for all of them per the KB, so an absent field is
  always a gap, never a deliberate omission.

## Migration Plan

No data migration. Purely additive to one existing merge branch; ships as a
normal code change with unit + integration test coverage (see tasks.md).
Reverting removes the backfill; nothing else depends on its presence.

## Open Questions

None — the design's scope is narrow enough (one branch, one well-understood
gap-fill pattern already used elsewhere in the same function) that no open
decision remains before implementation.
