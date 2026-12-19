## Why

Line numbers in this change are at `HEAD c6ca6fd0` (`main` after #314), before this change's own edit.

GitHub issue #327, found by #313 (PR #322) and left as its follow-up. `validateAIResolvedResult`
(`src/tools/intent-resolution.ts:629`) checks most of what the AI writes before any path reads it. Two gaps remain.

1. **The AI operation's confidence numbers need only be finite.** `checkAiOperationObject` replaces a non-finite
   `operation.confidence` with 0 (`src/tools/operation-classifier.ts:649`), and `shapeCandidate` removes an
   `operation.candidates[]` entry whose confidence is not finite (`:469`). Any finite number passes both. #313 holds the
   top-level `confidence` and `entityConfidence` to 0 to 1 (`isConfidenceInRange`, `intent-resolution.ts:2052`). Reproduced
   through the real handler (`design.md`, "Observed"):
   - `operation.confidence` of `1.5` or `-0.2` is returned as written on the three paths that keep the AI's operation, and
     `dispatchIntent` accepts `override: true` for it on the AI-only and both-failed paths. `1e999` becomes 0, and the
     override is refused.
   - A candidate confidence of `1.5` or `-0.2` is returned in `operation.candidates` and in `operationCandidates`.
2. **Unknown AI keys pass through unchecked.** #271 trims the operation object to its keys and #303 trims each domain
   candidate, but the answer itself and its `entityConfidence` keep every key the AI wrote:
   - an extra key on `entityConfidence` reaches the response and the audit row on five of the six answer paths;
   - an unknown top-level key (`foo`, `verification`), or a key the service owns (`renegotiationNeeded`,
     `renegotiationReason`, `sessionId`), reaches the response on the same five paths.

## What Changes

- **One range for every AI confidence.** `isConfidenceInRange` moves from `intent-resolution.ts` to
  `operation-classifier.ts`, unchanged, and both files use it. A number is never clamped.
  - `operation.confidence` outside 0 to 1 takes the existing rule's replacement, `0` (#271's value; design D2).
  - An `operation.candidates[]` entry whose confidence is outside 0 to 1 is removed, as a non-finite one is today. A
    non-empty list that loses every entry still gets #265's one stand-in entry, so it stays non-empty.
- **The AI's answer keeps only the keys the response contract allows.** `validateAIResolvedResult` trims the answer once,
  before its `resolved` return, after #303's and #313's checks:
  - top level: the 16 keys of `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` that `prompts/intent-resolution.md` asks the AI to write.
    Every other key is removed, including the schema's keys the service owns and an AI-written `verification` (#236).
  - `entityConfidence`: its three numbers. `locationStatus` is passed on to #304's `removeAiLocationStatus`, which removes it
    right after with its own log line.
  - A key the service writes later (the merge, the gate, the reasoning step, the correlation ids, #236's `verification`) is
    not affected: the trim runs at ingress.
- **Logs: key names and types, never values.** One info line, `AI answer keys removed`, when the trim removes anything. Each
  key name is bounded as an AI identifier, at most 10 are listed, and a count gives the total. Item 1's changes are logged
  on #271's and #265's existing lines.
- Unchanged: every honest answer (the same object, no log line); the output schema; the REST paths; every warning code. No
  dispatch decision becomes looser. Two become stricter: an out-of-range `operation.confidence` now reads as 0, so
  `dispatchIntent` refuses `override: true` for it, as it already does for `1e999`.

## Capabilities

### New Capabilities
- `ai-answer-keys`: the AI's answer to `resolveIntent` keeps only the keys the response contract allows, at the top level
  and on `entityConfidence`.

### Modified Capabilities
- `ai-operation-object-shape`: a `confidence` outside 0 to 1 becomes `0`, as a non-finite one does.
- `operation-ambiguity-candidates`: an operation candidate whose confidence is outside 0 to 1 is removed, as a non-finite one
  is.

## Impact

- `src/tools/operation-classifier.ts`: `isConfidenceInRange` (moved here, exported); `shapeCandidate` and
  `checkAiOperationObject` use it; two doc comments.
- `src/tools/intent-resolution.ts`: imports `isConfidenceInRange`. In `validateAIResolvedResult`, one step before its
  `resolved` return, after #313's. Beside #313's helpers, `trimAiAnswerKeys` and its key sets are new. Nothing after the
  `resolved` return changes.
- Tests: a new unit file, `tests/unit/tools/intent-resolution-answer-keys-ingress.test.ts`, through the real handler on the
  shared answer paths (`tests/unit/tools/helpers/ai-answer-paths.ts`). Range cases are added to #271's and #265's files:
  `operation-object-check.test.ts` and `operation-candidate-shape.test.ts` (the helpers), and
  `intent-resolution-operation-object-shape.test.ts` and `intent-resolution-candidate-shape.test.ts` (the handler, with
  `dispatchIntent`'s override refusal). No change to `tests/integration/tools/ai-stub-resolve-intent.test.ts` (#236 owns it
  this round; design D8).
- Docs: one paragraph in `docs/analysis/intent-resolution-pipeline.md`, after #313's. Changelog fragment
  `changelog.d/327-trim-ai-answer-to-contract.bugfix.md`.
- Callers: an out-of-range AI operation number is no longer returned; an unknown AI key no longer reaches the response or
  the audit row.
