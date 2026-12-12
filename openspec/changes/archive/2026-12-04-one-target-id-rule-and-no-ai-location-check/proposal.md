## Why

Line numbers in this change are `src/tools/intent-resolution.ts` at `main` `b2f5d3c0`, before this change's edit, unless another
file is named.

GitHub issue #314 lists three places where resolveIntent answers a question in a different way from the rest of the service, and
asks for a fourth to be confirmed. Each item was reproduced through `handleResolveIntentTool` before any edit (`design.md`,
"Reproduction"):

1. **The draft-id renegotiation reads only `target.draftId`.** The M4 `TARGET_DRAFT_REQUIRED` branch (`:4729-4741`) asks an
   AI `submitExistingDraft` or `authorSpecDraft` for a draft id when its id is under `intentId`, `id` or `specId` (`:4731`). The
   dispatcher fills `{id}` and `{draftId}` from any of the four (`targetIdOf`, `src/tools/operation-dispatcher.ts:70-72`, used by
   `buildConfirmationBody` at `:52`). #295 (PR #299) moved `TARGET_ID_REQUIRED` to `targetIdOf` (`:4768`) and listed this branch as
   a follow-up.
2. **The read exemption ignores `target.id`.** `validateAIResolvedResult` exempts an AI read from needing a service type and a
   specification only when it names a target id or is `listIntents` (`:817`). It counts `intentId`, `draftId` and `specId`
   (`aiHasTargetId`, `:810-814`), not `id`, which #273's shape check keeps. So an AI read whose id is under `id` is turned into
   `INCOMPLETE_AI_RESPONSE`, and the merge then treats the AI as failed.
3. **The no-AI path skips the location-grounding check.** With no AI provider (`:2846-2851`), the deterministic result is
   returned without `applyLocationGroundingWarning`. Both AI-failure fallbacks call it (`:2922`, `:2949`). The reproduction shows
   the gap is real: `create surgical slice in Atlantis` (a location the knowledge base does not know) comes back
   `dispatch.ready: true` with a confirmation token when no AI is configured, and `LOCATION_NOT_GROUNDED`, not ready, when the AI
   failed.
4. **An empty AI location skips the check** (`:2621`). The reproduction confirms every such result is held, or is dispatch-ready
   only where the deterministic path alone is, with the same confirmation body.

## What Changes

- The `TARGET_DRAFT_REQUIRED` condition asks `!targetIdOf(target)` instead of `!target.draftId`. A draft operation that names its
  id under `intentId`, `id` or `specId` is no longer asked for it; it gets the decision the same id under `draftId` gets.
- `aiHasTargetId` is `!!targetIdOf(target)`. An AI read whose id is under `id` is exempt from the completeness check, as the same
  id under `intentId` is.
- The no-AI branch of `doIntentResolution` calls `applyLocationGroundingWarning` on the deterministic result before returning it,
  as the two AI-failure fallbacks do.
- Item 4 is pinned by tests and not changed.

Not changed: every MCP tool schema and REST path; `targetIdOf`, `fillPath` and the dispatcher; `applyLocationGroundingWarning`
itself; the dispatch gate; the number checks of `validateAIResolvedResult` before its `resolved` return and the domain-candidate
helpers (#313); the MCP input schema of `dispatchIntent`, which strips `operation.target.id` (owner's decision, #295).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: "The id-required renegotiation reads the target id the way the dispatcher does" covers the
  draft-id renegotiation too.
- `ai-fuzzy-match-confidence-gate`: the read exemption reads the target id the way the dispatcher does (added); the deterministic
  path alone gets the location-grounding check, and an empty AI location releases nothing (added); the missing-target
  renegotiation's wording names the dispatcher's four keys (modified, no behaviour change: #295 changed the code).

## Impact

- Code: `src/tools/intent-resolution.ts`: `aiHasTargetId` in `validateAIResolvedResult` (after its `resolved` return), the M4
  `TARGET_DRAFT_REQUIRED` condition, and the no-AI branch of `doIntentResolution`. Three statements and their comments.
- Tests: `tests/unit/tools/intent-resolution-ai-field-trust.test.ts` (extended).
- Docs: `docs/nlp-natural-language-guide.md` (the no-AI path's `LOCATION_NOT_GROUNDED`).
- Behaviour a caller can see:
  - **Stricter (item 3):** with no AI provider configured, a resolved write whose location the knowledge base did not ground
    (for example `create surgical slice in Atlantis`) is held with `LOCATION_NOT_GROUNDED` and has no token. It was dispatch-ready
    with a token. This is what the same request gets when the AI is configured and fails.
  - **Stricter (item 2):** an AI read that names its id only under `id`, with no service type or specification, against a
    deterministic result of a different operation (for example the AI's `getIntent` against `delete intent int-7`) is held with
    `OPERATION_DIVERGENCE`. It used to be discarded as incomplete, and the deterministic delete was dispatch-ready with a token.
    The same AI answer with the id under `intentId` was already held.
  - Otherwise, a result changes only which hold the caller sees (item 1: no `TARGET_DRAFT_REQUIRED` where the id is under another
    key; item 2: `AI_ONLY_UNCORROBORATED` instead of `TARGET_ID_REQUIRED`), or loses an `AI_PATH_FAILED` that was not true
    (item 2, both paths agree). No held result becomes dispatch-ready.
