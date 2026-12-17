## Why

Line numbers in this change are at `HEAD ea4953af` (`main` after #284), before this change's own edit.

GitHub issue #294 names two gaps in what `resolveIntent` returns for an ambiguous request. Both were read from the code by the
units of #277 (PR #288) and #286 (PR #291), and both are reproduced here through the real handler (`design.md`, "Observed").

**1. An AI candidate list with no complete entry leaves the ambiguous result with no candidates.** Both ambiguity merges in
`mergeAIandRegexResultsInner` (`src/tools/intent-resolution.ts:1990`) fill in `candidates` from the other path only when the
kept side has none at all (`:2035-2037`, `:2115-2118`), and drop incomplete entries only afterwards (`:2082-2091`,
`:2164-2173`). So when the AI writes candidates and none is complete (no `matchedAlias`, a string `confidence`), the AI's list
blocks the fallback and then filters to nothing: the caller gets `ambiguous: true` with no candidates, although the
deterministic path had complete ones. A list that is not an array, or that holds a `null`, does worse: the filter throws and
the whole call fails with `UNEXPECTED_ERROR` (`:4655`), the exception text in its message.

**2. An "id required" sentence replaces the ambiguity explanation.** In the M4 block of `handleResolveIntentTool`, the
`TARGET_DRAFT_REQUIRED` branch (`:4527-4537`) and the `TARGET_ID_REQUIRED` branch (`:4557-4570`) assign `guidance` without
looking at `refinementNeeded` or `ambiguous` (`:4534-4536`, `:4569`). The `OPERATION_UNDETERMINED` branch above them
(`:4517`) does check both, and its comment says why: the domain guidance must not be overwritten. So on a blocked ambiguous
result whose operation needs a target id, "Your intent matches multiple services (...)" (copied there for the AI's result by
#277 since `0f852fd6`) becomes "please provide the id", and the caller is not told what to clarify about the service.

## What Changes

- **Item 1.** One helper decides the domain `candidates` of both ambiguity merges (the hard block and the override-gated
  divergence): it takes the kept side's list, applies the deterministic-confidence patch exactly as today, keeps the complete
  entries, and only if none is left does the same with the other path's list. A value that is not an array, or an entry that
  is not an object, counts as incomplete instead of throwing. When the kept side had a list and none of it was complete, one
  info line says so, with a type, a count and whether the other path's list was used: no candidate text.
- **Item 2.** In the `TARGET_DRAFT_REQUIRED` and `TARGET_ID_REQUIRED` branches, the `guidance` assignment is skipped when the
  result is blocked for refinement (`refinementNeeded` or `ambiguous`) and already carries a service sentence. Nothing else in
  those branches changes: `dispatch`, `renegotiationNeeded` and `renegotiationReason` are set exactly as today, and the branch
  conditions are untouched (issue #295 changes the `TARGET_ID_REQUIRED` condition).
- **Behaviour change (no schema change).** An ambiguous result now carries the deterministic candidates where the AI's list had
  no complete entry, or was not a list (before: none, or the call failed). A blocked result whose operation needs a target id
  keeps its service sentence (before: the id sentence replaced it); its `renegotiationReason` still says which id is missing.
- Unchanged: a list with at least one complete entry (only its complete entries come back, as before, never merged with the
  other path's); no candidates when neither path has a complete one; the deterministic-confidence patch, which still runs
  before incomplete entries are dropped; the id sentence wherever the result is not blocked, or is blocked but carries no
  service sentence (a deterministic failure with `errors` only, the common case); every other guidance writer; every dispatch
  decision.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, any warning, any dispatch decision, readiness or token.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `operation-ambiguity-candidates`: adds the requirement "A domain-ambiguous result carries the complete domain candidates
  either path found", and modifies "Domain-ambiguity guidance is not overwritten" so that it also covers the two
  id-required renegotiation sentences on a result blocked for refinement. (The not-yet-archived change
  `strip-ai-operation-candidates-in-resolve-intent` adds a different requirement to this capability; the two do not touch
  the same requirement.)

## Impact

- `src/tools/intent-resolution.ts`: a new helper beside `formatContestedServices` (`:1970`), used by the two ambiguity merges
  in place of their fallback, patch and filter blocks (`:2035-2037`, `:2070-2091`; `:2114-2135`, `:2152-2173`); and the two
  `guidance` assignments of the id-required branches (`:4534-4536`, `:4569`). No other function.
- Tests (reproduced first, red before the fix): a new block in
  `tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts` (item 1) and one in
  `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` (item 2), both through the real handler on the shared
  scripted-AI harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`, unchanged). No new phase in
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D7). One existing assertion changes:
  `tests/unit/tools/intent-resolution-merge.test.ts` "drops the entire candidates field when every item is incomplete" gave
  the deterministic side complete candidates and expected none, which is the defect; it now gives both sides incomplete ones.
- Docs: `docs/analysis/intent-resolution-pipeline.md` (the M4 gate list and the "Still open" sentence #277 left); changelog
  fragment `changelog.d/keep-ambiguity-candidates-and-explanation.bugfix.md`.
- Callers: a caller that found no `candidates` on an ambiguous result, or an `UNEXPECTED_ERROR`, now finds the deterministic
  candidates; a caller that read the id sentence on a blocked ambiguous result now reads the ambiguity sentence and finds the
  id requirement in `renegotiationReason`.
