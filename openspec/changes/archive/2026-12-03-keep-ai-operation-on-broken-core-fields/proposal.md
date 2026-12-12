## Why

Line numbers in this change are at `HEAD f6da3ba2` (`main` after #272), before this change's own edit.

GitHub issue #275 (found by the unit that fixed #271, PR #273) says that when the AI's top-level `operation` object has an
`operation` or `operationClass` that is not a string, or an `inScope` that is not a boolean, `validateAIResolvedResult` treats
the whole object as absent (`intent-resolution.ts:651-660`: `aiResult = { ...aiResult, operation: undefined }`), and the merge
then uses the deterministic classifier's operation (`:2328-2341`, and the same fallback on the other merge paths). When the two
paths resolved with different operations, that removes the disagreement the dispatch gate holds on. #273 rejected this "treat
as absent" rule for every other field of the object for exactly this reason (its `design.md` D2) and left these three fields
on it because they were out of its scope.

A handler-level probe through the real `handleResolveIntentTool` (the shared scripted-AI harness,
`tests/unit/tools/helpers/reasoning-summary-harness.ts` and `operation-candidates-harness.ts`), on the unmodified code, for each
of the three fields missing, of the wrong type and `null`, on the four AI paths (both resolved with the same operation, both
resolved with different operations, only the AI resolved, neither resolved), plus reads and the confirmed-live shape the old
rule was written for, posting each response to `dispatchIntent` with its token and with `override: true, dryRun: true`:

- **Reproduced: a held divergence becomes dispatch-ready.** Both paths resolved, the AI named `submitExistingDraft` and the
  deterministic path `createIntent`. Honest, the result is held (`OPERATION_DIVERGENCE`, `TARGET_DRAFT_REQUIRED`). With any of
  the nine broken shapes (each field missing, `42` or `"true"`, `null`), the result is the deterministic `createIntent`,
  `dispatch.ready: true` with a signed token, and `dispatchIntent` with that token **sent `POST
  /intentManagement/v5/intent`**. The same for a non-object `operation` (the string `"submitExistingDraft"`).
- **Reproduced on reads too, by a second route.** The AI named `deleteIntent` and the deterministic path `getIntent int-4821`:
  honest, held (`OPERATION_DIVERGENCE`). With `operation`, `operationClass` or `inScope` broken, the object is absent, so the
  read/destructive exemption later in `validateAIResolvedResult` (`:779-787`) does not apply, the AI path fails as
  `INCOMPLETE_AI_RESPONSE`, and the deterministic `getIntent` is returned ready.
- **Not a decision change, but the AI's operation is replaced**, on the other three paths: with both paths naming the same
  operation, the broken answer is ready with a token, as the honest one is; with only the AI resolved, or neither, it is held,
  as the honest one is, but carries the deterministic operation (`reason` `defined` where the AI wrote `inferred`).
- **The confirmed-live shape** (`resolved: false`, `ambiguous: true`, `operation.operation: null`, `operationClass` and
  `inScope` omitted; the comment at `:637-650`): held on every path, with the deterministic operation.

The full table is in `design.md`. Whether the live model omits these fields today is not known; it has written the last shape.

## What Changes

- **The three fields come under #273's rule, in the one pass that already checks the object.** `checkAiOperationObject`
  (`src/tools/operation-classifier.ts`) already turns an `operation` that is not a catalogued name into `unknown` and an
  `operationClass` outside the vocabulary into `unknown`, whatever their type. It now also checks `inScope`: a value that is
  not a boolean becomes the catalogue's scope for the (checked) operation, `false` for one the catalogue does not hold (the
  rule `make()` uses, `operation-classifier.ts:154`). A truthy `operation` value that is not an object is checked as an object
  with none of its fields, so it becomes the service's `unknown` operation.
- **The AI's operation object is no longer treated as absent.** `validateAIResolvedResult` drops the line that removed it.
  The three-field type check stays only to write its warning; the object goes on to `checkAiOperationObject`, so the merge,
  the dispatch gate and every sink see the AI's object with the service's values in the broken fields. The divergence hold
  then sees two different operations.
- **The warning keeps its prefix, level and payload (types only); its suffix says what now happens**:
  `AI produced an incomplete operation object — keeping it with the service's values`. `AI operation object checked` also
  records each replaced field, as for any other field.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, the merge, the M4 block, the dispatch gate, `dispatchIntent`,
  any `warnings[]` entry the service writes, or any decision for an honest answer (it comes back as the same object, no log
  line). An AI answer with no `operation` value at all still takes the deterministic operation (the merge's deliberate "AI
  omitted operation classification" fallback, unchanged).

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `ai-operation-object-shape` (created by `check-ai-operation-object-in-resolve-intent`, not yet archived): the object check
  covers `operation`, `operationClass` and `inScope` too and never makes the object absent; the incomplete-operation warning's
  requirement follows.

## Impact

- `src/tools/operation-classifier.ts`: `checkAiOperationObject` (the `inScope` rule, a non-object value). Nothing else.
- `src/tools/intent-resolution.ts`: `validateAIResolvedResult`'s three-field block (`:637-660`: its comment, warning text and
  the removed line) and the stale comment in the merge's domain-ambiguity branch (`:2054-2060`). Not the merge's logic, the
  M4 block, the dispatch gate, or `src/tools/operation-dispatcher.ts` (#276).
- Tests: a handler-level unit file `tests/unit/tools/intent-resolution-operation-core-fields.test.ts`; rows added to
  `tests/unit/tools/operation-object-check.test.ts`; #273's handler file's warning constant; the two
  `validateAIResolvedResult` tests in `tests/unit/tools/intent-resolution-merge.test.ts` that pinned the old drop; one added
  (eighth) phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`).
- Docs: `docs/analysis/intent-resolution-pipeline.md`; changelog fragment `changelog.d/keep-ai-operation-on-broken-core-fields.bugfix.md`.
- Callers: an answer with a broken one of the three fields now carries the AI's operation (or `unknown`) with the service's
  values instead of the deterministic one. Where the two paths named different operations it is held where it was ready. On
  the paths that were already held, the response shows `unknown` (and the M4 block asks for an explicit action) where it showed
  the deterministic operation, and `dispatchIntent` refuses an override (`UNKNOWN_OPERATION`; `OVERRIDE_NOT_ALLOWED` for a
  non-object value, whose confidence is the service's `0`) where it built the deterministic request.
