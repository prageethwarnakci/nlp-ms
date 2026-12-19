## Why

`resolveIntent` occasionally returns a resolved request body with
`expression.expressionValue.context.preferences: {}` instead of omitting the
key. Root cause (issue #147): `reconcilePreferencesFromRegex` is the only
place that strips an AI-emitted empty `preferences` object today, but it only
runs in the "both AI and regex succeeded" merge branch
(`mergeAIandRegexResultsInner`, `src/tools/intent-resolution.ts:1787`). The
"only AI succeeded" branch (`src/tools/intent-resolution.ts:1727-1749`, taken
whenever regex fails entirely while AI resolves) returns `aiResult` without
ever calling it, so the empty object — a documented, non-deterministic LLM
JSON-generation quirk despite the prompt's explicit OMIT instruction — passes
through uncorrected. Confirmed non-deterministic via CI run 36291485166 (PR
#146): the failing assertion did not reproduce on an identical-code retry of
the same job.

## What Changes

- Strip an empty `context.preferences` object universally, in
  `stripUnknownIntentBodyFields` (`src/tools/intent-resolution.ts:1299-1330`)
  right after its existing `stripUnknownKeys(preferences, ...)` call, instead
  of relying on branch-specific reconciliation. This function already runs on
  every gated result via `stripUnknownRequestFields` →
  `stripUnknownIntentBodyFields`
  (`src/tools/intent-resolution.ts:3661-3663`, the defense-in-depth pass run
  unconditionally before the dispatch confirmation token is signed), so the
  fix covers the AI-only branch, the both-succeeded branch, and any future
  merge branch without needing a matching `reconcilePreferencesFromRegex`
  call added to each one individually.
- Add a unit test: an AI-only-branch (or equivalently, a post-strip) result
  with `preferences: {}` and no `preferredAccessTechnology` merges/strips to
  a result with `preferences` omitted from `context` entirely.

## Capabilities

### New Capabilities
- `empty-preferences-object-stripping`: universal (branch-independent)
  removal of an empty `context.preferences` object from the resolved
  request body before dispatch.

### Modified Capabilities
(none — this closes a gap in existing field-stripping behavior; no existing
spec's documented requirements change)

## Impact

- `src/tools/intent-resolution.ts`: `stripUnknownIntentBodyFields` gains one
  post-strip empty-object check; no change to `reconcilePreferencesFromRegex`
  or either merge branch's control flow.
- Downstream IC-MS/ID-MS request bodies: `context.preferences` will never be
  sent as `{}` regardless of which merge branch produced the result.
- Tests: new unit coverage in
  `tests/unit/tools/intent-resolution-field-stripping.test.ts` (existing file
  already covers `stripUnknownIntentBodyFields`/`stripUnknownRequestFields`).
