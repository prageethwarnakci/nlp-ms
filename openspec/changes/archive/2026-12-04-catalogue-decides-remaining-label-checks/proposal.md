## Why

Line numbers in this change are `src/tools/intent-resolution.ts` at `main` `f79cf061`, before this change's own edit, unless
another file is named.

GitHub issue #304 names three places in `resolveIntent` that still read a value the AI can write, where the catalogue or the
deterministic path owns the answer. The unit that worked #240 (PR #289) found them and recorded each as an open question
(`openspec/changes/check-ai-claimed-class-and-status/design.md`, Open Questions 2 to 4). They are the same kind of gap that #240,
#254, #273, #280 and #285 closed elsewhere.

1. **The location-grounding warning skips by the class label.** `applyLocationGroundingWarning` (`:2467`) does not add
   `LOCATION_NOT_GROUNDED` when `result.operation.operationClass` is `read` or `destructive` (`:2480-2481`). #285 (PR #290) moved
   the reasoning summary's same check to the catalogue class (`src/tools/intent-reasoning-summary.ts:298-299`).
2. **The dispatch gate reads `inScope` from the result.** `evaluateDispatchGate` (`:4359-4361`) needs `operation.inScope`, the
   value on the result, which an AI answer writes. The M4 renegotiation already reads the catalogue's scope (`:4597`).
3. **An AI-written `entityConfidence.locationStatus` reaches the caller.** The merge replaces or removes it only when both paths
   resolved (`reconcileLocationFromRegex`, `:950-955`, called `:2320`). On a result the merge builds from the AI's answer alone, the
   AI's value is returned.

Reproduced through the real handler before any source edit (design.md, "Reproduction"): every item changes what the caller gets
for a dishonest AI answer, and item 2, with a catalogue that holds an operation out of scope, makes a result dispatch-ready that
the honest answer does not make ready. Item 3 also lets a value outside the output schema's enum through, which the MCP SDK
rejects. With the real catalogue (every operation in scope) no item changes a dispatch decision today.

## What Changes

- `applyLocationGroundingWarning` decides "read or destructive" by the catalogue class of the named operation
  (`getOperationMeta(...)?.safetyClass`), and falls back to the label only for an operation the catalogue does not hold, as #285
  did.
- `evaluateDispatchGate` withholds a result whose operation the catalogue holds out of scope. The `inScope` on the result still
  withholds when it is false, so the gate is never looser than today.
- The handler removes an AI-written `entityConfidence.locationStatus` from the AI's answer right after
  `validateAIResolvedResult`, before the merge (`removeAiLocationStatus`, one info log line with the value's type). The status a
  caller sees is then the deterministic one or none on every path. The both-resolved sync in `reconcileLocationFromRegex` is
  unchanged.

Not changed: the MCP tool schemas, the REST paths and shapes, any honest result (every result whose label equals its catalogue
class, and every AI answer with no `locationStatus`), the M4 renegotiation, `validateAIResolvedResult`, the domain-candidate
helpers, the merge's branches, `dispatchIntent`, and the label itself (it stays on the result as the AI wrote it).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: the location-grounding warning follows the catalogue's class and an AI-written grounding
  status is removed on every path (one added requirement, and the AI-only requirement's exceptions and three scenarios updated);
  the dispatch gate also needs the catalogue's scope.

## Impact

- Code: `src/tools/intent-resolution.ts` (`applyLocationGroundingWarning`, `evaluateDispatchGate`, the new
  `removeAiLocationStatus` and its one call in `doIntentResolution`, and the provenance backstop's comment).
- Tests: `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` (extended). Existing pins of the old behaviour updated in
  `intent-resolution-ai-only-dispatch-gate`, `intent-resolution-ai-only-hold-operation-match`,
  `intent-resolution-fail-closed-dispatch-gate`, `intent-resolution-ai-text-bounds` and
  `intent-resolution-service-owned-warning-reasons` (design D4).
- Docs: `docs/analysis/intent-resolution-pipeline.md` (two paragraphs).
- Behaviour a caller can see: only for an AI answer whose label differs from the catalogue class, which carries a
  `locationStatus`, or whose operation the catalogue holds out of scope. Each of these now gets the honest answer's result. Every
  such result was already withheld with the real catalogue, and is still withheld.
