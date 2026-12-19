## Why

Follow-up to issue #222. `resolveIntent` can return `dispatch.ready: true` together with a signed confirmation
token for a read or destructive operation while the same result says `resolved: false` (usually with
`refinementNeeded: true`, sometimes `ambiguous: true`). Three read-only investigations traced the shape and one
executed it with a stubbed AI; this change reproduced it again through the real handler before touching any code
(see design "Context").

The shape of the AI output: the AI answers `resolved: false` but its `operation` object is complete (for example
`deleteIntent`, `operationClass: "destructive"`, `inScope: true`, `reason: "defined"`, with a `target.intentId`
the user never typed). The deterministic path also fails (the text has no delete verb, or has both a create and a
delete verb, or is a read with no id). The merge then returns the AI's unresolved result with its operation
untouched, and the final dispatch gate never looks at `resolved`, `refinementNeeded` or `ambiguous` for a read or
destructive class, because it takes the class from the result's own `operationClass` label (a field of the AI's
JSON). A second variant: the AI labels a `createIntent` as `destructive`, which skips the `resolved` requirement
the same way and yields a signed POST carrying an AI-written body. `dispatchIntent` then performs the call when
the caller passes the token back.

A confident, resolved AI answer is held back in the shapes traced by the earlier work; the hole this change closes
is specific to results that are not resolved or are ambiguous.

## What Changes

Behaviour tightening only, at the one final dispatch gate in `handleResolveIntentTool`. No response field is added
or removed, `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, the REST shapes and every prompt are unchanged.

- A result is dispatch-ready only when it is `resolved`, not `refinementNeeded` and not `ambiguous`, for **every**
  operation class (read and destructive lose their exemption from `resolved`).
- The class used by the gate, and by the branch that decides "ready with no token" versus "ready with a signed
  token", is the operation catalogue's safety class for the named operation (`getOperationMeta`), not the
  `operationClass` the result carries. An operation the catalogue does not contain is never dispatch-ready. A
  result whose own `operationClass` label disagrees with the catalogue class is withheld (this keeps the change
  strictly narrowing: it can only withhold a result, never make one ready or change whether it carries a token).
- The decision moves into one small exported pure function, `evaluateDispatchGate`, so each term can be tested on
  its own. `inScope`, `reason: "defined"` and the dispatch-gating warnings are evaluated exactly as before; `inScope`
  is not recomputed from the catalogue here.
- One structured, content-free log line records a withheld decision (request id, a fixed reason, the catalogue
  class and three flags).

Out of scope, recorded in the design as follow-ups: taking the operation from the deterministic path in the
both-failed and ambiguity merge branches, requiring the target id to equal the one the deterministic classifier
extracts, building the dispatch request from the signed confirmation body, and the `override:true` bypass of the
readiness flag.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: the requirement "A write resolved by the AI path alone stays dispatch-gated" is
  modified (its read/destructive exemption is an exemption from the AI-only hold only, and the remaining
  readiness conditions are now defined by a new requirement), and one requirement is added ("A result is
  dispatch-ready only when it is resolved and unambiguous, by the catalogue's class").

## Impact

- Code: `src/tools/intent-resolution.ts` (the final dispatch gate in `handleResolveIntentTool`; one new exported
  function; the comments the change makes false). No new import: `getOperationMeta` is already imported.
- Contract: none. A result that was `dispatch.ready: true` with `resolved: false`, `refinementNeeded: true` or
  `ambiguous: true` is now `dispatch.ready: false` with no `confirmationToken` and no `confirmationBody`. No
  result that was withheld becomes ready, and no ready result changes its token-or-no-token outcome.
- Tests: new unit file `tests/unit/tools/intent-resolution-fail-closed-dispatch-gate.test.ts`; the existing
  dispatch tripwire `intent-resolution-ai-only-dispatch-gate.test.ts` is extended only on its return paths R3b and
  R5 (an AI operation object and a readiness assertion). No integration test is added or edited (the integration
  directory belongs to the tester role, and the local Kind cluster cannot be started on this machine); the
  existing integration jobs in CI are the regression evidence. No existing integration assertion is flipped (see
  design D6).
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; a changelog fragment.
- Cost: none. No extra pass, no AI call, no prompt change.
- Not touched: `prompts/`, `dispatchIntent`, the confirmation-token logic, the AI-only provenance backstop, the
  location grounding gate, the audit table.
