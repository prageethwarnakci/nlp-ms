## Context

See proposal.md - Why. Two functions in `src/tools/intent-resolution.ts`
touch `context.preferences` today:
- `reconcilePreferencesFromRegex` (defined ~1085, called only at line 1787,
  inside the both-succeeded branch of `mergeAIandRegexResultsInner`) —
  fills/validates `preferredAccessTechnology` and is the only place that
  currently deletes an empty `preferences` object, but only on that one
  branch.
- `stripUnknownIntentBodyFields` (1299-1330) — a pure allowlist filter, run
  unconditionally on every gated result via `stripUnknownRequestFields`
  (3661-3663), regardless of which merge branch produced the result. It
  already strips unknown keys from `preferences` (1328-1329) but never
  checks whether that leaves `preferences` itself empty.

## Goals / Non-Goals

**Goals:**
- Guarantee `context.preferences` is never `{}` in a dispatched request
  body, independent of which merge branch ran.
- Fix in exactly one place so no future merge branch can reintroduce the
  gap by forgetting to call a reconciliation function.

**Non-Goals:**
- Changing `reconcilePreferencesFromRegex`'s existing
  `preferredAccessTechnology` fill/validate/exclusion logic — untouched.
- Adding `reconcilePreferencesFromRegex` to the AI-only branch — considered
  and rejected (see Decisions).

## Decisions

**Strip the empty object in `stripUnknownIntentBodyFields`, not by calling
`reconcilePreferencesFromRegex` from the AI-only branch.**

Alternative considered: add a `reconcilePreferencesFromRegex(...)` call to
the "only AI succeeded" branch (src/tools/intent-resolution.ts:1727-1749),
mirroring the both-succeeded branch. Rejected because:
- `reconcilePreferencesFromRegex` takes `regexResult` as a source to
  reconcile against, but in the AI-only branch `regexResult` failed
  entirely and carries no trustworthy `preferredAccessTechnology` to
  reconcile with — calling it there would be using the function outside
  the precondition its own doc comment (1050-1084) describes.
  `stripUnknownIntentBodyFields` needs no such precondition: it just
  removes an object with zero keys.
- `stripUnknownIntentBodyFields` already runs unconditionally on every
  gated result (3661-3663), so fixing it there covers the AI-only branch,
  the both-succeeded branch, and any future branch in one place, instead
  of requiring every branch to separately remember to call a
  reconciliation function.

**Delete `preferences` after the existing `stripUnknownKeys` call, not
before.** Stripping unknown keys can itself empty an otherwise non-empty
object (e.g. an AI value with only unrecognized keys), so the emptiness
check must run after that strip to catch that case too (see spec scenario
"Stripping unknown keys empties an otherwise non-empty preferences
object").

## Risks / Trade-offs

- [Risk] A future legitimate preferences field gets added but the empty
  check still treats a `{}` with that key absent as "empty" and deletes
  it, even if downstream would treat an empty preferences object as
  meaningfully different from absent. → Mitigation: `preferences` is
  purely a soft-hint container per ii_ms_specification.md §6.3 (cited in
  `reconcilePreferencesFromRegex`'s doc comment); II-MS "preserves
  preferences for downstream selection guidance" but never treats an
  absent vs. empty container differently. No behavior change if this
  assumption ever needs revisiting — it's a one-line check to update.
- [Risk] None to existing callers: `stripUnknownIntentBodyFields` never
  adds or invents values (per its own doc comment, 1292-1298); this change
  keeps that invariant — it only ever removes an already-empty object.

## Migration Plan

None needed — internal-only field-stripping behavior change, no API
surface, no schema, no data migration. Rollback is a plain revert.
