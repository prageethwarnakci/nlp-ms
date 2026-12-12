## Why

`resolveIntent`'s merge step (`mergeAIandRegexResultsInner`, `src/tools/intent-resolution.ts`)
treats every AI/regex disagreement on `targets`/`constraints` the same way: it logs a
generic `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE` warning and always keeps the AI's
values as authoritative, regardless of how far those values actually are from ground
truth. Observed live: resolving "create a load balancer in Melbourne" returned AI values
(`serviceClass: standard, priority: standard, redundancyRequired: false, maxLatencyMs: 50,
minAvailabilityPercent: 99.9, maxJitterMs: 10, maxPacketLossPercent: 0.5`) that matched
**neither** the regex-derived KB defaults (`premium/high/true/10/99.99/5/0.01`) **nor**
the code's own hardcoded fallback constants in `parseDefaultsFromConfig`
(`src/tools/intent-resolution.ts:2051-2085`). That combination — AI disagreeing with both
independent sources of truth at once — is a much stronger signal of AI hallucination or a
KB-lookup miss than an ordinary close-call numeric disagreement, but today's warning
doesn't distinguish the two.

Correction after code inspection: `dispatch.ready` is in fact *already* forced to `false`
for this case — `DISPATCH_GATING_WARNING_REASONS` (`src/tools/intent-resolution.ts:862-870`)
includes `TARGETS_DIVERGENCE`/`CONSTRAINTS_DIVERGENCE`, and `isDispatchable`
(`src/tools/intent-resolution.ts:3523-3524`) blocks dispatch whenever *any* such warning is
present, regardless of severity. So the live Melbourne example was correctly blocked, not a
gap in gating. The actual gap is narrower: **every** divergence — a one-unit rounding
mismatch or a value with no relation to any known source — produces the identical warning
code, message shape, and blocked state. A human reviewing the response (or deciding whether
to override and re-dispatch) has no way to tell "AI's number is a bit off" from "AI's
number isn't corroborated by anything the system knows," even though the latter warrants
far more scrutiny before any manual override.

## What Changes

- Add a distinct check, run after the existing regex/AI comparison, that classifies a
  divergence as **high-severity** when the AI's value matches neither the regex-derived
  value nor the system's hardcoded fallback default for that field.
- Emit a new warning code (e.g. `AI_VALUE_UNCORROBORATED`) for fields meeting that
  condition, in addition to (not replacing) the existing `TARGETS_DIVERGENCE`/
  `CONSTRAINTS_DIVERGENCE` codes, so ordinary AI/regex disagreement doesn't get louder and
  existing gating behavior (already correct) is untouched.
- No change to `dispatch.ready` computation itself — both severities already block
  dispatch via the existing `DISPATCH_GATING_WARNING_REASONS` set. This change is purely
  about giving a human (or an automated override workflow) the information needed to
  triage *which* blocked resolutions are safe to manually re-approve versus which need a
  fresh re-resolution.
- Leave the existing divergence warnings and AI-wins merge policy unchanged for the
  ordinary case (AI ≠ regex, but AI's value still matches a known fallback or is otherwise
  plausible) — this change only adds a stronger, additional signal, it does not change what
  "AI wins" means for normal divergence.

## Capabilities

### New Capabilities
- `intent-divergence-corroboration`: detects when a resolved AI value for `targets`/
  `constraints` fields is uncorroborated by both the regex extraction and the system's
  hardcoded fallback defaults, and surfaces a distinct, stronger-severity warning for it
  (dispatch is already blocked for any divergence today; this adds triage information, not
  a new block).

### Modified Capabilities
(none — no existing `openspec/specs/` capabilities are defined yet in this repo; this is
additive behavior layered on `resolveIntent`'s existing merge step)

## Impact

- `src/tools/intent-resolution.ts`: `reconcileTargetsFromRegex`/
  `reconcileConstraintsFromRegex` gain the new corroboration check against
  `parseDefaultsFromConfig`'s hardcoded fallback constants; no change to
  `DISPATCH_GATING_WARNING_REASONS` or `isDispatchable` — both severities already gate
  identically.
- Response schema: `warnings[]` gains a new possible `reason` value
  (`AI_VALUE_UNCORROBORATED`), additive alongside the existing `TARGETS_DIVERGENCE`/
  `CONSTRAINTS_DIVERGENCE` warnings for the same field when applicable; no breaking change
  to existing fields, and no change to `dispatch.ready` values callers already see.
- Callers/humans that inspect `warnings[]` (not just `dispatch.ready`) to decide whether a
  blocked resolution is safe to override gain a way to distinguish the two severities.
- Test coverage: unit tests for the new classification logic in
  `tests/unit/tools/intent-resolution*.test.ts`, asserting the new warning appears only
  when AI matches neither regex nor hardcoded default, and does not appear (or change
  `dispatch.ready`) for ordinary divergence.
