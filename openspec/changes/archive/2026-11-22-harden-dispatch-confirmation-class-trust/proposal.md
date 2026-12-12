## Why

`dispatchIntent` decides whether a real write needs a verified confirmation
token from a label the caller sends back, while the dispatcher decides what
request to build from the operation catalogue. The two can disagree and nothing
reconciles them:

- `src/tools/dispatch-intent.ts:277` sets
  `needsConfirmation = !dryRun && resolveResult.operation.operationClass !== 'read'`.
  `operationClass` is a field of the resolve result the caller posts back, not
  something the server recomputes.
- `dispatchOperation` ignores that label and routes on the catalogue's safety
  class for the operation name (`src/tools/operation-dispatcher.ts:112`,
  `:129-142`). Its create, conditional and destructive handlers only check that a
  token string is present (`:168`, `:227`, `:320`); they never verify it, as the
  comment at `dispatch-intent.ts:271-276` already notes.
- Nothing between the client and line 277 compares the two. The input schema
  types `operation` and `operationClass` as free strings
  (`src/tools/intent-resolution.ts:213-214`, reused at `dispatch-intent.ts:63-69`),
  and the REST route only checks that the body is an object
  (`src/interfaces/rest-api.ts:697-705`) before calling the handler
  (`:719`). Line 277 is the only place the supplied label gates anything. The
  label is also echoed on the `needs_confirmation` response (`dispatch-intent.ts:308`)
  and copied by the dispatcher into its `UNKNOWN_OPERATION` and `UNSUPPORTED_CLASS`
  outcomes (`operation-dispatcher.ts:119`, `:148`), which the handler forwards
  (`dispatch-intent.ts:362`); none of those echoes affects gating or routing.

A resolve result whose operation names a catalogue write but whose class is
`read` therefore skips token verification and, given any non-empty token string,
executes the write path. This was
reproduced, not just read (throwaway test with the HTTP layer stubbed, not
committed): for a catalogue create, a conditional and a destructive operation,
each labelled `read`, with `override:true` and a made-up non-empty token,
`dispatchIntent` returned `dispatched`, `verifyConfirmation` was called 0 times,
and the stubbed HTTP layer received POST, GET+PUT and GET+DELETE respectively. The
same inputs with the honest class returned `rejected` / `INVALID_TOKEN`,
`verifyConfirmation` was called once, and no request was sent. `override:true` is
not a barrier: `dispatch.ready` is also caller-supplied, and the same result came
back with `dispatch.ready: true` and no override.

What the token is meant to guarantee (`src/tools/confirmation-tokens.ts`): that
the body executed is the one that was signed and shown for confirmation (HMAC over
method, path, operation, body and target). The label lets a caller opt out of
that check altogether, so a one-field edit collapses the two-step handshake to
"send any non-empty string". It is the same family as the AI-only gate PR #161
closes: trusting a class label that is not derived from code. (Whether a token
that does verify is bound to the request that then runs is a separate question;
see design, "Adjacent finding".)

The severity is bounded and should not be overstated. When authentication is
configured, callers present one shared bearer token (`src/interfaces/mcp.ts:547-552`,
`src/interfaces/bearer-auth.ts:29-37`) and per-caller authorization is deferred to a
future access-control layer (policy comment above the dispatch gate,
`src/tools/intent-resolution.ts:3779-3781`). Such a caller can already obtain a
valid token for an in-scope write that it can phrase to `resolveIntent`, and the
existing override bootstrap already signs a token over whatever operation, target
and body it posts (`dispatch-intent.ts:297-304`), so a hand-built request is
executable in two calls today. This is a defect in the integrity of the
confirmation handshake, relevant because the MCP client is an AI agent and the
token is what forces a server-issued, body-bound confirmation step; it turns two
calls into one and removes the server-issued token. It is not an authorization
bypass.

## What Changes

- In `handleDispatchIntentToolInner`, derive `needsConfirmation` from the
  catalogue safety class of the named operation (`getOperationMeta`), the same
  source `dispatchOperation` routes on, instead of from the supplied
  `operationClass`. Only a catalogue `read` operation is exempt; an operation the
  catalogue does not contain, and one whose catalogue class is not a standard class
  (for example a missing `x-safety-class`, which parses as `unknown`), is not
  exempt (fail closed).
- A supplied class that disagrees with the catalogue is normalised, not rejected:
  the label is ignored for gating and one structured warning is logged. The
  warning carries the operation, the catalogue class, the request id and a bounded
  form of the supplied class: the class itself when it is one of the recognised
  classes, `invalid` for any other value, `absent` when none was supplied. The
  supplied class is free text chosen by the caller, so an unrecognised value is
  never logged (found in code review). On a
  `needs_confirmation` response for a catalogued operation the echoed
  `operationClass` becomes the catalogue's. The echoes this change does not touch
  keep the supplied label: the dispatcher's `UNKNOWN_OPERATION` and
  `UNSUPPORTED_CLASS` outcomes, and a `needs_confirmation` for an uncatalogued
  operation (there is no catalogue class to echo). They govern nothing.
- **Behaviour change (no schema change).** A mislabelled `read`-class write now
  gets the same treatment as the honestly labelled one: `needs_confirmation` with
  a bootstrap token when the result is not dispatch-ready, `override:true` is set
  and no token is supplied, `INVALID_TOKEN` for an unverified token, `dispatched`
  only for a valid one. The inverse mismatch (a catalogue read operation carrying a
  write-class label) no longer demands a token; it has no side effects. Honest
  callers, `dryRun`, and the `override` rules do not change.
- Tests first, in the implementation PR: a minimal integration test written
  before the code (RED), and new unit cases through `handleDispatchIntentTool`;
  the cases that exercise the change fail on the current code, the controls pass
  before and after. Then the implementation in
  `src/tools/dispatch-intent.ts` only.
- No change to the token format, the input or output schemas, the REST and MCP
  shapes, the catalogue, or `src/tools/operation-dispatcher.ts`.

## Capabilities

### New Capabilities
- `dispatch-confirmation-gate`: how `dispatchIntent` decides that a real dispatch
  needs a verified confirmation token. No existing spec covers the dispatch layer:
  the only spec that touches dispatch gating, `ai-fuzzy-match-confidence-gate`,
  concerns `resolveIntent`'s own readiness decision for AI-resolved results, a
  different subject and a different tool. This capability is scoped to the
  requirement this change touches and does not attempt to specify all of
  `dispatchIntent`.

### Modified Capabilities
(none)

## Impact

- `src/tools/dispatch-intent.ts`: a few lines around `:277` and `:308`;
  `getOperationMeta` is already imported (`:22`). No other production file.
- Callers: only a request whose class disagrees with its operation name behaves
  differently. The regex classifier derives the class from the catalogue
  (`src/tools/operation-classifier.ts:144-153`), so a client passing that output
  back unchanged sees no change. The AI path can supply its own class (PR #161
  covers the AI-only case on the resolve side), and a result carrying a class that
  disagrees with its operation would now be treated by the operation name at
  dispatch.
- Tests (all in the implementation PR, none in this proposal): a new integration
  test, `tests/integration/tools/dispatch-class-trust.test.ts`, covering the
  mislabelled write over the REST route, the honest-class control and an honest
  read, written first; a new unit test file,
  `tests/unit/tools/dispatch-intent-class-trust.test.ts`, with a small catalogue
  fixture for the non-standard-class case. A scripted pass over the
  operation/class pairs in the test tree found 127 pairs in 23 files by the
  literal rule (every `operation` within three lines of every `operationClass`) and
  108 pairs in 23 files when each `operationClass` is paired with its nearest
  `operation`. The mismatching pairs (24 and 8 respectively, in the same 6 files)
  are resolver, merge and reconcile fixtures, a test that calls `dispatchOperation`
  directly, `unknown` sentinels and adjacent-object artefacts; none is a resolve
  result handed to `handleDispatchIntentTool` or `/api/v1/nlp/dispatches`, so no
  existing test changes. Task 1.2 re-runs the script and records those figures (an
  earlier preliminary count of 103 pairs could not be reproduced), and the tasks
  also check the docs examples that use made-up tokens.
- Out of scope: the AI-only gate (PR #161); any change to the token format; the
  related question of whether a valid token is bound to the operation actually
  executed (see design, "Adjacent finding"), which needs its own change; per-caller
  authorization.
