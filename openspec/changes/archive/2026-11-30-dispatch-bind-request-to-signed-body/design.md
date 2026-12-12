## Context

See proposal.md for the problem and the reproduction. Current state, from the tree
this change is based on (`origin/main` at `0fd035f4`):

- **What is signed.** `resolveIntent` builds `buildConfirmationBody(operation,
  requestBody)` and signs it (`src/tools/intent-resolution.ts:4181-4186`). The body is
  `{ method, path, operation, requestBody, target }` (`src/tools/operation-dispatcher.ts:38-60`):
  the method and path come from the catalogue entry of the operation with the target id
  substituted (`:50-52`), `operation` is the operation name, `target` is the posted
  `operation.target` object. The token is `HMAC-SHA256(JSON.stringify(body, nullReplacer))`
  (`src/tools/confirmation-tokens.ts:23-28`): key-order sensitive, `null` object members
  and `undefined` dropped, no expiry, no state. The caller receives the response with
  `null` members already left out (`wrapMcpResponse`, `intent-resolution.ts:1567-1575`).
- **What is verified.** `handleDispatchIntentToolInner` takes the posted
  `dispatch.confirmationBody` when the result says `ready` and carries one, otherwise it
  rebuilds the body from the posted operation and request body
  (`dispatch-intent.ts:336-338`), and verifies the token against it (`:372`). A token is
  required for every non-dry-run operation the catalogue does not class as `read`
  (`:326`).
- **What is executed.** The verified token is passed on, and the request is built by
  `dispatchOperation` from `resolveResult.operation` (the operation name, hence the
  safety class and method), `resolveResult.operation.target` and `resolveResult.requestBody`
  (`:391-398`). The dispatcher only checks that a token string is present
  (`operation-dispatcher.ts:168`, `:227`, `:320`). Execution is keyed on the catalogue's
  `ifMatch` flag of that operation (`dispatch-intent.ts:448-453`), and the destination is
  chosen from the posted `operation.service` (`:287-292`).
- **Every part of the executed request, and who controls it today.**

  | Part | Source | Signed? | Controlled by the caller? |
  |---|---|---|---|
  | Method | catalogue method of the operation (`create` is POST, `read` GET and `destructive` DELETE by class, `operation-dispatcher.ts:174`, `:291`, `:327`; conditional from the catalogue) | yes (`method`) | through the operation name |
  | Path | catalogue path with the target id (`:228`, `:241`, `:253`, `:321-345`) | yes (`path`) | through operation and target |
  | Body | create and conditional: `requestBody`; destructive and read: none (`:291`, `:327-351`); falsy bodies are dropped (`buildRequest`, `:379`) | yes for create and conditional (`requestBody`); a destructive body is signed but never sent | yes, the posted `requestBody` |
  | `Content-Type` | by method (`:357-381`) | no | no (follows the method) |
  | `Authorization` | server environment token, by service (`dispatch-intent.ts:288-290`) | no | **yes, through the posted `operation.service`** |
  | Base URL | server environment, by service (`dispatch-intent.ts:436-438`) | no | **yes, through the posted `operation.service`** |
  | `If-Match` | fetched live by a GET of the resource (`src/clients/intent-management-client.ts:137-161`) | no | no |
  | Query string | none exists in any catalogue path or in either builder | n/a | no |

- **What is not signed but chosen by the caller** is therefore the service, with its
  base URL and bearer token. Everything else the caller can influence is in the signed
  body.
- **Reads** carry `dispatch: { ready: true }` and no token (`intent-resolution.ts:4172-4175`);
  nothing is signed, and a client can request the same GET directly.
- **Where the signed and the dispatched path already differ.** The dispatcher fills a path
  with the first of `id`, `draftId`, `intentId`, `specId` and fills both `{id}` and
  `{draftId}` with it (`operation-dispatcher.ts:126`, `:228`). `buildConfirmationBody`
  fills `{id}` with the first of `intentId`, `draftId`, `specId`, and `{draftId}` with
  `draftId` alone (`:50-52`), and never reads `id`. For a target with one id under the
  label the path expects they agree; for two different ids, or an id under another
  label (the AI can return a draft id as `intentId`), the signed path is not the
  dispatched one (reproduced for `deleteIntent` with `{intentId: A, draftId: B}` and for
  `deleteDraft` with `{intentId}`). The confirmation preview for such a result shows a
  path other than the one that runs.
- **Where the posted object comes from.** REST passes the body to the handler as it is
  (`src/interfaces/rest-api.ts:719`, no schema applied). MCP validates it against
  `DISPATCH_INTENT_TOOL_INPUT_SCHEMA` first (`dispatch-intent.ts:64-67`), which rebuilds
  `operation` and `target` object by object (`intent-resolution.ts:262-277`) and keeps
  `requestBody` as a record (`:315`); `confirmationBody` is `z.unknown()`. A posted
  result can therefore differ from the issued one in key order of `target` and in
  `null` members without being tampered with, which the comparison below has to
  tolerate (tests pin the executed request for each write operation as issued, after the
  JSON round trip, and after the MCP schema).
- **Existing tests.** On the base commit,
  `tests/unit/tools/dispatch-intent-execution.test.ts:59-66`, `:76-91`, `:175`, `:234`
  and `:264` sign hand-built bodies such as `{ operation, requestBody }` with no method,
  path or target, and post a target the body does not contain. They encode the defect:
  a signature over a body without the target binds no target. They are changed to sign
  what `resolveIntent` signs (`buildConfirmationBody`). `dispatch-intent-input-validation.test.ts:29`
  signs the same hand-built shape but only on paths that stop before execution, and is
  unchanged. Every other existing dispatch unit test passes untouched.

### Threat model

The caller is an authenticated client. In scope: a client or agent that confirms one
action and then performs another (edits the posted result between the confirmation and
the call), and a confirmation prompt that shows the signed body while the request is
built from something else. Out of scope: a client that skips the prompt and obtains a
token for the request it wants (`override:true` on a not-ready result bootstraps a token
for whatever operation, target and body the caller posts; see Open Questions), token
theft or replay (no expiry, no state), and per-caller authorization.

## Goals / Non-Goals

**Goals**
- What runs is what the token signed: for a real write, the method, path and body sent
  are the signed ones, and a result that does not describe the signed request is refused
  with a content-free error and no HTTP call.
- One place builds the request, so the invariant cannot drift: the executed request is
  derived from the verified object, and a final equality check holds at the point of
  sending.
- An honest dispatch sends exactly the request it sent before, for every operation
  class, however the client posts the result back unchanged.

**Non-Goals**
- No change to the token format, the signed text, the key-order sensitivity, or the
  schemas.
- No change to `dryRun`, `override`, the readiness checks, the catalogue-class lookup,
  reads, the prompts, `intent-resolution.ts`.
- Not an authorization change, and not a fix for `override:true` bootstrapping a token.

## Decisions

### D1. Build the request from the verified signed body, and also require the posted result to describe it

Two ways to bind the request to the signature:

- **A. Derive from the verified body only.** Use the signed `operation`, `target` and
  `requestBody`; ignore the posted ones. Cannot drift, but a client that edited the
  posted request is silently given the confirmed action instead of the edited one, and
  gets no signal that its edit was dropped.
- **B. Re-derive from the posted result and refuse on a difference.** Rebuild the
  confirmation body from the posted operation and request body, compare with the signed
  one, send the posted request if equal. A loud failure, but it still sends from the
  posted object, so anything the comparison does not see reaches the wire: it ignores
  `null` members (the signature does), so a `null` member added to a merge-patch body
  would be sent.
- **C (chosen). Both.** Verify, reduce the body to its canonical form, refuse when the
  rebuilt body differs from it, and build the request from the canonical signed body.
  Refusing makes an edited request visible (a distinct error, a content-free log line)
  and gives the client the chance to confirm again; building from the signed body means
  that whatever the comparison deliberately tolerates (key order, `null` members) cannot
  reach the request. Neither half is redundant: with only the comparison a `null` member
  is sent, with only the derivation an edit is silently dropped.
- **D. Sign more** (add headers, service, the posted operation object, to the signed
  text). Rejected: it changes the token for every issued result, breaks tokens already
  issued, and the extra parts are derivable from what is signed (the service from the
  operation via the catalogue, headers from the method and the environment).
- **E. Keep the confirmation server-side** (store what was confirmed, look it up by
  token). Rejected: the design is stateless on purpose (`confirmation-tokens.ts` header),
  and a store adds a failure mode for nothing the signed body does not already give.

What the caller sees on a mismatch: `status: "rejected"`, `error.code:
"CONFIRMATION_MISMATCH"`, and the message `The request does not match the request that was
confirmed (differs in: <parts>). Resolve the intent again and confirm the new request.`
where `<parts>` is the comma-separated subset of `method, path, operation, requestBody,
target` that differs, in that order. It names parts, never values, so nothing from the
body or the target reaches the caller's error or a log. No request is sent; there is no
partial execution (the ETag GET of a conditional operation is part of sending). The log
line is one structured `warn` with the request id and the same part names.

A new code rather than `INVALID_TOKEN`: the token is valid, the request is not the
confirmed one, and a client that retries on `INVALID_TOKEN` by re-resolving should do the
same here, but the audit row (`error_detail`) should say which.

### D2. The canonical form is the parse of the signed text

`canonicalConfirmationBody(body)` is `JSON.parse(JSON.stringify(body, nullReplacer))`,
where the replacer is the one `signConfirmation` uses. It is the object whose signature
is the token: `verifyConfirmation(token, canonical)` equals `verifyConfirmation(token,
posted)` by construction, and what is executed is what was verified. A member the
signature does not see is not in it; array elements that are `null` stay (the replacer
turns them into `undefined`, and `JSON.stringify` writes `null` for those, so the text
and the parse agree). The key order is kept, because the signed text has it.

[Risk] The replacer is duplicated from `confirmation-tokens.ts`, which this change does
not touch -> A test signs the canonical body and the original and requires the same
token, for a body with `null` members at several depths and in an array; a drift in
either replacer fails it. (Exporting one canonicaliser from `confirmation-tokens.ts` is
the cleaner shape; it is left for a change that may touch that file.)

### D3. The comparison tolerates what the signature cannot see, and nothing else

`differingConfirmationParts(signed, rebuilt)` compares the five parts one by one after
reducing each side to its canonical form and sorting object keys at every depth. Key
order inside `target` and `requestBody` therefore does not matter, and neither does a
`null` member or an undefined part; array order does, and any changed value does. Two
reasons to tolerate order. The MCP input schema rebuilds `operation.target` key by key
(`intent-resolution.ts:269-273`), so a posted result can legitimately differ in order;
and an agent that re-serialises the result it was given should not be refused for
that. This is separate from the confirmation body's own key order, which stays
significant because the token is over its text: a client that reorders
`dispatch.confirmationBody` is refused with `INVALID_TOKEN` today and still is
(pinned by a test). The signed text is not normalised to make that tolerant, because
that would change every issued token.

### D4. One path builder

`dispatchOperation`'s handlers and `buildConfirmationBody` call one function to fill a
catalogue path: the dispatcher's existing rule (first of `id`, `draftId`, `intentId`,
`specId` for both placeholders), with the same base path. The request sent for an
honest result is unchanged by construction (it already used that rule); the signed
path now says what runs. Alternatives: keep the builders apart and compare their
output at dispatch (an honest result with a two-id target would then be refused, a
regression for a flow that works today); make the dispatcher use the signed path
instead of building one (it would then run the path the user was shown, which for a
two-id target differs from what ran before: a changed honest flow). The signed path
changes in exactly the cases where it used to differ from the dispatched one, and for
those the preview is now truthful. A parameterised test runs every catalogue operation
with every target shape through both and requires the same method and path.

[Risk] A token issued before this change for a two-id or relabelled target carries the
old path -> It still verifies, the comparison rebuilds a different path and refuses with
`CONFIRMATION_MISMATCH` (a path with an empty segment is not a request to run); the
client resolves again. These results are rare (the id label disagrees with the path),
and the refusal is the safe failure.

### D4a. A final check at the point of sending

After `dispatchOperation` returns a request for a verified write, `differingRequestParts`
compares its method, path and body with the signed body: equal method and path, and a
body that is either absent (destructive) or equal to the signed `requestBody`. A
difference is `CONFIRMATION_MISMATCH` again. With one path builder this cannot fire for
an honest or a tampered result today; it is there so that a future change to a handler
(a method hardcoded in one place, a body added to a delete) fails closed instead of
silently decoupling the request from the signature, and a test makes the dispatcher
return a different request to prove it.

### D5. The destination service follows the catalogue

`isIdMs` and the bearer token come from `getOperationMeta(operation).service` instead of
the posted `operation.service`, the same move the previous change made for the
confirmation class. The signed body carries the operation name, from which the
catalogue gives the service, so no new signed part is needed. For every result the
classifier produced the two agree: `make()` takes the service from the catalogue
(`operation-classifier.ts:144-153`) and the resolve side's only other literal is the
`unknown` sentinel (`intent-resolution.ts:2254`, `:2269`), which is never catalogued
and never dispatches. An operation the catalogue does not contain falls back to IC-MS
settings, and `dispatchOperation` refuses it before any request is built. The dispatch audit
row (`handleDispatchIntentTool`, the `target_service` column) read the posted `service` too;
left alone it would record the service a tampered label named instead of the one that was
contacted (found in code review, CR-001), so it takes the catalogue service of the audited
operation as well. [Risk] A row for an operation the catalogue does not contain used to
carry the posted `service` and now carries none -> Nothing is sent for such an operation
(`UNKNOWN_OPERATION`), so there was no contacted service to record; the audit query by
`targetService` only filters on a stored value.

### D6. What stays unsigned, and why that is acceptable

`Content-Type` follows the method; `Authorization` and the base URL are server
configuration selected by the catalogue (D5); `If-Match` is fetched from the resource
at execution time and is the optimistic-concurrency token, not caller input; there is
no query string. None needs binding once the service is derived from the catalogue. The
destructive body is signed but never sent; D4a lets it be absent but never different.

### D7. Reads are out of scope

A read has no token and nothing is signed, so there is nothing to bind, and a caller can
issue the same GET directly. A result that names a catalogue `read` operation but also
carries a confirmation body for a write is still dispatched as the GET of the posted
operation: no write class is involved, since both the token requirement and the
routing read the catalogue class of the same name (previous change). Pinned by a test.

### D8. Placement and tests

The helpers live in `operation-dispatcher.ts` next to `buildConfirmationBody`, the
function that defines the signed shape, and `dispatch-intent.ts` calls them; nothing
changes in `intent-resolution.ts`. Handler-level tests drive `handleDispatchIntentTool`
with `fetch` stubbed and sign with `buildConfirmationBody` + `signConfirmation`, as the
gate does. The honest cases carry the executed request for each write operation
written out by hand and verified against the code before the change (they pass before
and after); the tamper cases fail before. Mutation checks: build the request from the
posted result again; skip the comparison; execute from the posted confirmation body
instead of the canonical one; drop the service lookup; restore the old path builder;
remove the final check. Each must fail a test.

## Risks / Trade-offs

- [A client legitimately edits the posted request after confirmation and expects the
  edit to run] -> It was never covered by the token; it is now refused with a clear
  code instead of running unconfirmed. The remedy is to resolve again.
- [An honest result is refused because the posted operation does not rebuild to the
  signed body] -> The rebuilt body uses the same builder that signed it; the comparison
  ignores order and `null` members; tests cover the three ways a result is posted
  (as issued, after the JSON round trip, after the MCP schema) for every write
  operation, and the existing CI integration jobs run the real resolve-to-dispatch
  round trips (`spec-authoring-end-to-end`, `intent-resolution-3/4/7`, the override
  handshakes).
- [`buildConfirmationBody`'s signed path changes for two-id and relabelled targets, so
  the token and `dispatch.confirmationBody` a resolve returns for those differ from
  before] -> The request sent does not change; the confirmation body was misleading
  there; no stored token is invalidated except the rare ones named in D4.
- [Hand-built confirmation bodies in tests and in any integration script no longer
  dispatch] -> Only the server mints tokens, always through `buildConfirmationBody`;
  the existing unit fixtures are updated, and `docs/` examples post `resolveIntent`
  output.
- [The canonicaliser duplicates a replacer] -> D2.
- [Tokens have no expiry] -> Unchanged and out of scope; binding does not make a token
  single-use.

## Migration Plan

No migration. No state, token format or schema changes. Tokens already issued keep
verifying, because the signed text is not touched, and they run the request their body
describes (D4 names the one corner that is refused). It deploys as an ordinary release
with no sequencing against `resolveIntent`: `resolveIntent` keeps calling
`buildConfirmationBody`, which now fills the path as the dispatcher does. Rollback is a
revert of the commit.

## Open Questions

- `override:true` bypasses `dispatch.ready` for a withheld result and bootstraps a token
  for whatever operation, target and body the caller posts, so a client that wants a
  different action can obtain a token for it through the override handshake. This change
  binds a confirmation to the request, not a caller to a policy; whether `override`
  should be limited (by what withheld the result, by who may override) is a separate
  product decision and is not touched here.
- Should a token carry an expiry, or be single-use? Today a token for a confirmed
  delete runs again each time it is posted. Not addressed; a separate change.
- The `needs_confirmation` preview (no token) shows the request built from the posted,
  unverified confirmation body (`dispatch-intent.ts:341-361`). It runs nothing, but a
  UI that renders it shows unverified text; it could instead show the rebuilt body.
- `request.headers.Authorization` carries the downstream bearer token back to the caller
  in the `needs_confirmation`, `dry_run` and `dispatched` responses, and existing tests
  assert it. Observed while reading `buildRequest`; unrelated to this change and not
  touched.
- Should `confirmation-tokens.ts` export the canonicaliser so there is one replacer
  (D2)? It needs a change in a file this one leaves alone.
