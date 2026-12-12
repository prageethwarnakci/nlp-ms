## Context

See `proposal.md` for the defect. This is how the token moves today and what has to
stay put.

`dispatchIntent` (`src/tools/dispatch-intent.ts`) picks the bearer token once
(`:326-329`) and uses that one value three times:

| Use | Where | Needs the token? |
|---|---|---|
| Preview request for `needs_confirmation` | `buildRequest(..., { bearerToken })`, `:400-405` | No, it is returned to the caller |
| Request built by the dispatcher (dry run, executed) | `dispatchOperation(..., { dryRun, bearerToken })`, `:456`; `buildRequest` writes `headers.Authorization`, `operation-dispatcher.ts:453-455` | Yes when executed, no when returned |
| The outbound client | `imClientOptions.bearerToken`, `:506`; `executeRequest` adds the header only if the request has none, `src/clients/intent-management-client.ts:39-44` | Yes |

The object `dispatchOperation` returns is **both** the response payload and the thing
that is sent: `dispatchOutcome.request` is returned at `:471` and `:542` and is the same
reference passed to `executeRequest` / `executeConditionalRequest` at `:517` and `:520`.
That aliasing is why a naive `delete request.headers.Authorization` is the wrong fix.

All three construction sites of the returned `request` (`:400`, `:471`, `:542`) leave
through one function, `handleDispatchIntentTool` (`:580-606`), whose only caller is the
MCP registration (`src/interfaces/mcp.ts:323`). `createDispatchIntentExecutor` (`:618`) also
calls it, but it is exported and registered nowhere.
MCP returns the whole result in `content` and `structuredContent`
(`mcp.ts:328-331`); `POST /api/v1/nlp/dispatches` re-parses `content[0].text` of the same
result. The output schema (`dispatch-intent.ts:151-156`) and type (`:123-128`) require
`request.headers` as a string record.

The comment at `dispatch-intent.ts:313-320` records a past bug: the token had been baked
into the request with the wrong value while the client's own token was ignored, which
silently defeated the ID-MS fallback. It is about the **outbound** request and stays true
here, because this change leaves the outbound request alone.

What was checked for other places the token or the request headers could leave:

- Logs: the structured logs in `dispatch-intent.ts` carry request id, method, path,
  operation, status and HTTP status, not headers. The one header log,
  `src/interfaces/mcp.ts:516`, is the inbound request and already goes through
  `redactSensitiveHeaders`.
- Audit: `auditDispatch` stores the downstream response body and the error, not the request
  (`dispatch-intent.ts:589-603`, `src/db/audit-types.ts:42-53`).
- Readers: nothing in the repository reads `request.headers` from a response. There is no
  GUI, web or client directory; `packages/agentic-tools` has no dispatch code;
  `schema/openapi.json` does not mention `Authorization`; `scripts/`, `eval/`, `examples/`
  and the prompts do not read the dispatch response.

### Threat model

A caller that can reach nlp-ms reads the IC-MS or ID-MS service token from a dry run of a
read. No confirmation token, write or `override` is needed. nlp-ms authentication is one
shared static `NLP_MS_AUTH_TOKEN` and runs only when that variable is set. What the token
allows depends on whether IC-MS and ID-MS accept it from the caller's network and on any
authorization they apply beyond it; neither was checked (Open Questions).

## Goals / Non-Goals

**Goals:**
- No `request` returned to a caller carries an `Authorization` header, on any outcome and
  on any return path added later.
- The request sent to IC-MS and ID-MS is byte-for-byte what it was, including the token
  choice (ID-MS falling back to the IC-MS token) and the two calls of a conditional write.
- The result still validates against the existing output schema.

**Non-Goals:**
- Not an authorization or authentication change; `NLP_MS_AUTH_TOKEN` is not touched.
- Not `override:true` minting a token for any body, and not token replay (#237).
- Not rotating the credentials. That is an operator action (below).
- Not redacting the downstream response body, which is IC-MS's or ID-MS's own answer.
- Not changing the schema, the tool description, `redactSensitiveHeaders`, or logging.

## Decisions

### D1. Redact a copy at the public exit of the tool

Options for "split what `buildRequest` returns from what is sent":

- **A. Do not put the token on the dispatcher's request** (drop `bearerToken` at `:404`
  and `:456`) and let `executeRequest` add it from `imClientOptions`. The token is the
  same value, so sending still works. Rejected: the dispatcher's own unit tests change
  (`operation-dispatcher.test.ts:70`, `:299`) although the dispatcher is not what leaks; it
  leans on an implicit fallback, so a future path that sends the dispatcher's request
  without client options would lose authentication silently; and it protects only the two
  call sites it edits, so a future `request` built another way would leak again.
- **B. Strip at each of the three construction sites.** Rejected: three places to
  remember, and a fourth site leaks by default.
- **C. Return a different type from the dispatcher** (a sent request plus a returned
  one). Rejected: it touches every handler and every dispatcher test for the same
  observable result.
- **D. Redact once, on a copy, in `handleDispatchIntentTool` (chosen).** Every outcome
  and every future `request` goes through it. `dispatchOutcome.request` stays intact
  inside `handleDispatchIntentToolInner`, so the outbound request does not change by
  construction. The edit is an import and a few lines.

### D2. The helper is pure, copies, and removes only `Authorization`

`redactRequestForCaller(request: DispatchRequest): DispatchRequest`, exported from
`operation-dispatcher.ts` next to `buildRequest`. It returns a new object with a new
`headers` object that has every key except `Authorization` (compared case-insensitively:
header names are case-insensitive, and an exact-key filter would silently stop working if
the casing at the write site ever changed). `method`, `path` and `body` are carried over.

Only `Authorization`. `Proxy-Authorization` and `Cookie` are never set by `buildRequest`;
filtering names nothing sets would be speculative scope. `redactSensitiveHeaders`
(`src/interfaces/header-redaction.ts`) is not reused: it replaces a value with
`***REDACTED***` and keeps the key, while the requirement is that the key is absent, and it
would add a `tools` to `interfaces` import for a one-line filter.

### D3. Keep the `headers` object

The output schema requires `request.headers`. Dropping the key, or returning `undefined`
when no header remains, would fail MCP output validation, the same class of defect an
earlier fix addressed (`changelog.d/fix-dispatch-intent-needs-confirmation-request-shape.bugfix.md`).
`Content-Type` is always present, and an empty object is returned in the unlikely case it
is not. Making `headers` optional is a schema change and is out of scope.

### D4. The outbound request is guarded by tests, not by code

Nothing is changed on the sending side. The positive guarantee is three tests: the unit
tests that read the `init` argument of the stubbed `fetch` (`Authorization` present, ID-MS
fallback, absent when unconfigured), the existing client test for the fallback
(`intent-management-client.test.ts:81-86`), and, for creates only, the integration stubs.
`stub-ic-ms-server.js` and `stub-id-ms-server.js` check `Authorization` (401 when missing,
403 without the `Bearer ` prefix) only inside `handleCreate`, which serves `POST /intent`
and `POST /intentSpecification`. A `GET`, `PATCH`, `PUT` or `DELETE` is answered without
looking at it. So an integration test that reaches `dispatched` proves the header was sent
only for a confirmed create; a dispatched read, and the ETag read and the update of a
conditional or destructive write, prove nothing about authentication there. Those are
pinned by the unit tests that read the `init` argument of the stubbed `fetch`. Making the
stubs check every verb would strengthen the integration evidence but is a separate change
to shared test infrastructure and is out of scope.

### D5. Spec deltas

ADDED: "The request returned to the caller carries no credential". MODIFIED, full text
copied: "A real write executes the request its confirmation token signed", whose scenario
"An honest dispatch sends the same request as before" said the `request` on the result is
unchanged (now: the sent requests are unchanged and the returned `request` is the same
minus `Authorization`); and "Dry-run, override and readiness behaviour are unchanged",
which gains a clause saying the previewed request carries no `Authorization`, so it does
not contradict the new requirement. The scenarios that say a dry run "carries the request
that would be sent" are still true (method, path and body are unchanged) and keep their
text.

### D6. Placement and tests

New unit file `tests/unit/tools/dispatch-intent-no-credential-in-response.test.ts` with
the paired negative and positive cases for each outcome, ID-MS fallback, the conditional
two-call case, the unconfigured case, and the helper itself (case-insensitive; the input
object and its `headers` are unchanged; other headers kept; `headers` kept when empty).
Existing assertions on the **returned** request change: the shared constants `IC_HEADERS`,
`IC_PATCH_HEADERS`, `ID_HEADERS`, `ID_PATCH_HEADERS` in `dispatch-intent-signed-body.test.ts`
(`:80-83`) are split into sent and returned variants, `:701` is inverted, and
`dispatch-intent.test.ts:104`, `:363` change. Assertions on the **sent** request are kept.
One new integration file, `tests/integration/tools/dispatch-intent-no-bearer-in-response.test.ts`.

Mutation checks, each of which must fail a test: remove the redaction call (the negative
tests, unit and integration, go red); make the helper `delete` the header on its input
(only the helper's own no-mutation tests go red: the wrapper redacts after the request was
already sent, so no end-to-end test can see the mutation, and the helper tests are the only
guard against a later change that moves the redaction before the send); redact
`dispatchOutcome.request` before it is sent and also stop passing `bearerToken` to the
client (the positive unit tests and the integration test go red); match the header name
case-sensitively against a `authorization` input (the helper test goes red).

## Risks / Trade-offs

- [A caller reads `request.headers.Authorization` from a response] -> Nothing in this
  repository does. It was the service's own credential, so no legitimate flow needs it.
  The changelog fragment says so.
- [The redaction mutates the object that is sent] -> Today the wrapper redacts after the
  request was sent, so this cannot happen. The helper copies anyway and its own unit tests
  pin that, because no end-to-end test can see a mutation (D6) and a later change could
  move the redaction before the send.
- [A later change returns a `request` from a path that bypasses the wrapper] -> The
  wrapper is the only public exit and has one registered caller; the unit tests call
  `handleDispatchIntentTool` and serialize the result the way `mcp.ts:328-331` does, not the
  inner function.
- [The token reaches a caller by another route, for example echoed in a downstream error
  body] -> Not addressed. No echo exists in the repository's stubs and the new tests
  serialize the whole result against a stubbed downstream that does not echo it. But the
  response body of IC-MS or ID-MS is returned in `response.body`, stored unfiltered in the
  audit row's `downstream_response` and served by the audit endpoint
  (`src/clients/intent-management-client.ts:54-63`, `dispatch-intent.ts:604-608`,
  `src/interfaces/rest-api.ts:642-656`), so an upstream that reflected the incoming
  `Authorization` header would still expose it. A security audit of this change recorded
  that as a Low, pre-existing residual risk. Redacting or allow-listing downstream bodies,
  with an adversarial echo test, would be a separate change.
- [Operators used a dry run to see the exact outgoing headers] -> The method, path and
  body are still shown. The header was only ever the configured token.
- [Merge conflicts with the #237 work in `dispatch-intent.ts` and
  `dispatch-intent-signed-body.test.ts`] -> The production edit is an import and a few
  lines at the end of the file; the test edit is a constant split. The override and token
  code is not touched.
- [The token has already been read by callers who should not have it] -> This change
  cannot undo that. See the operator follow-up.

## Migration Plan

No data, config or schema migration. Deploy as usual; roll back by reverting the commit.
Clients that pass `resolveIntent` output back unchanged see no difference; clients that
displayed `request.headers` see `Content-Type` only.

Operator follow-up, outside the code: if callers beyond trusted ones have had access to
nlp-ms, rotate `IC_MS_BEARER_TOKEN` and `ID_MS_BEARER_TOKEN`. Rotation is independent of
this change and is needed even after it ships, because the old values were readable.

## Open Questions

- Whether IC-MS and ID-MS are reachable from the networks nlp-ms callers sit on, and
  whether they apply authorization beyond the service token. This sets how urgent the
  rotation is, not what the code does.
- Whether every deployment sets `NLP_MS_AUTH_TOKEN` (the Helm values were not checked).
  With it unset, no credential is needed to reach the endpoint.
- Whether `redactSensitiveHeaders` and the new helper should one day share a single list of
  sensitive header names. Not needed now: they redact different things in different ways.
