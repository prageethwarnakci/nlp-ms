## Context

`resolveIntent` runs an AI tool-loop and a regex-only extraction concurrently
(`doIntentResolution`, `src/tools/intent-resolution.ts`), then merges them in
`mergeAIandRegexResultsInner`. For `targets` (`maxLatencyMs`, `minAvailabilityPercent`,
`maxJitterMs`, `maxPacketLossPercent`) and `constraints`
(`serviceClass`, `priority`, `redundancyRequired`), the merge always keeps AI's value and
warns (`TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE`) when it differs from regex's value
(`reconcileTargetsFromRegex`/`reconcileConstraintsFromRegex`, both around
`src/tools/intent-resolution.ts:822-903`).

Regex derives these fields from (a) explicit values in the intent text, else (b) a flat,
location-agnostic `defaults` block parsed out of the domain's KB `resolution-config.md`
(`parseDefaultsFromConfig`, `src/tools/intent-resolution.ts:2051-2085`). That same function
also defines hardcoded fallback constants used if the KB block itself can't be parsed.

`isDispatchable` (`src/tools/intent-resolution.ts:3523-3524`) already blocks
`dispatch.ready` whenever any warning with a reason in `DISPATCH_GATING_WARNING_REASONS`
(includes `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE`) is present — confirmed by reading
the code, not assumed. This was incorrectly described as a gap in an earlier draft of the
proposal; it is not. Live observation: a "create a load balancer in Melbourne" resolution
returned AI values matching neither the regex/KB-derived defaults nor the hardcoded
fallback constants, and correctly got `dispatch.ready: false`. The real, narrower problem
is that the warning attached to that response is indistinguishable from an ordinary,
low-stakes AI/regex rounding disagreement — both use the same `reason` code and message
shape, so a human triaging blocked resolutions can't tell which ones are "probably a minor
AI quirk, safe to eyeball and override" versus "AI produced a value corroborated by
nothing the system knows, don't trust it without re-resolving."

## Goals / Non-Goals

**Goals:**
- Let a human (or override tooling) distinguish, from the response alone, whether a
  divergence warning reflects an AI value uncorroborated by *both* regex extraction and
  system-hardcoded fallback defaults, versus an ordinary AI/regex disagreement.
- Keep the check field-scoped: it fires per diverging field, not once per whole response,
  so a resolution with one severe field and one minor field is described accurately.
- Zero change to existing `dispatch.ready` computation, existing warning codes, or the
  AI-wins merge policy — this is strictly additive information.

**Non-Goals:**
- Not changing which value ends up authoritative (AI still wins on any divergence).
- Not adding a new dispatch-blocking condition — both severities are already blocked.
- Not attempting to detect hallucination via anything beyond corroboration-by-two-sources
  (e.g. no semantic/LLM-based plausibility check on AI's number).
- Not covering `location`, `operation`, or `preferences` divergence — those have their own
  gating reasons already and are out of scope for this change.

## Decisions

**Decision: compare AI's value against the hardcoded fallback constants, not against a
new "trusted defaults" concept.**
`parseDefaultsFromConfig`'s hardcoded constants (`src/tools/intent-resolution.ts:2051-2085`)
already exist as the last-resort ground truth when the KB config itself is unparseable.
Reusing them means the new check needs no new data source or config — it's a second
`!==` comparison against a value the code already computes as part of the regex path today.
Alternative considered: introduce a brand-new "expected value" table independent of both
the KB and the hardcoded constants — rejected as duplicating the fallback constants and
introducing another thing to keep in sync.

**Decision: new `reason` code (`AI_VALUE_UNCORROBORATED`), additive alongside
the existing divergence warning for the same field, not a replacement.**
Keeps `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE` semantics ("AI and regex disagreed")
intact for any consumer already matching on those reason strings, while giving upgraded
consumers a second, more specific signal to check for. Alternative considered: reuse the
existing warning but add a `severity` field to `ResolutionError` — rejected for this change
because it touches the shared warning type used by every other warning reason in the file
(location, operation, preferences, etc.), a much larger blast radius than adding one new
reason string scoped to this check.

**Decision: run the corroboration check inside
`reconcileTargetsFromRegex`/`reconcileConstraintsFromRegex`, immediately after the existing
divergence detection, rather than as a separate pass.**
Both functions already have `aiValue`/`regexValue` in scope per diverging field; the
corroboration check only needs one more comparison (`aiValue !== hardcodedDefault`) using
data already available at that point. Alternative considered: a standalone
`checkCorroboration()` function called separately from `mergeAIandRegexResultsInner` —
rejected as unnecessary indirection for a check that only makes sense in the context of an
already-detected divergence (uncorroborated-but-not-diverging is not a case that exists:
if AI matches regex, by definition AI matches the same value regex would have used, which
came from the same KB defaults check to begin with, for the no-explicit-value case).

## Risks / Trade-offs

- [Risk] Hardcoded fallback constants drift out of sync with the KB's own `defaults` block
  over time (e.g. someone updates `resolution-config.md`'s defaults but not the code
  constants), causing false-positive `AI_VALUE_UNCORROBORATED` warnings whenever AI
  correctly returns the *current* KB default but it no longer matches the stale hardcoded
  constant. → Mitigation: compare against regex's *actual resolved value* for that field
  (which already prefers the live KB default when available) as the primary corroboration
  source, and treat the hardcoded constant as a secondary corroboration source — a field
  is only flagged `AI_VALUE_UNCORROBORATED` if it matches *neither*. If regex resolved the
  live KB value, that alone protects against constant drift; if the KB was also
  unparseable that day, both sources have failed and the flag is appropriate as evidenced.
- [Risk] Alert fatigue if the corroboration check is too easily triggered (e.g. any
  legitimate close numeric rounding gets flagged as severe). → Mitigation: the check is an
  exact-match comparison identical in kind to the existing divergence check (not a fuzzy
  "close enough" heuristic), so its trigger rate is bounded by the same divergence rate
  already observed in production — it only adds a *sub-classification* of divergences
  already happening, never a new trigger.
- [Risk] `redundancyRequired` and `serviceClass`/`priority` are enums/booleans, not numeric
  — "uncorroborated" for these is a simple equality check, no rounding/threshold ambiguity
  to worry about, so this risk is numeric-target-field-specific only.

## Migration Plan

No data migration. Deploy as a normal code change:
1. Implement the corroboration check and new warning reason.
2. Add unit tests (see tasks.md).
3. Ship behind no flag — this is purely additive to `warnings[]`, safe for any consumer
   that doesn't hard-fail on an unrecognized `reason` string (existing consumers already
   tolerate unknown warning reasons, per the additive history of this warnings array).
4. No rollback complexity: reverting the code change removes the extra warning entries;
   nothing else depends on their presence.

## Open Questions

- Should `AI_VALUE_UNCORROBORATED` list which specific fields were uncorroborated (vs. the
  full diverging-fields list already in the paired `TARGETS_DIVERGENCE`/
  `CONSTRAINTS_DIVERGENCE` message), or repeat the full list for clarity? Leaning toward:
  list only the uncorroborated subset, since the paired warning already lists all
  diverging fields — repeating them would be redundant.
