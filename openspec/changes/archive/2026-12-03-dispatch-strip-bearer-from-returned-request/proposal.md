## Why

`dispatchIntent` hands the downstream service's long-lived bearer token back to
whoever called it. Every response that carries a `request` (`needs_confirmation`,
a dry run, a non-dispatched outcome, `dispatched` and `rejected`) has
`request.headers.Authorization = "Bearer <IC_MS_BEARER_TOKEN or ID_MS_BEARER_TOKEN>"`.

- The token is chosen from the process environment in
  `src/tools/dispatch-intent.ts:326-329` (`ID_MS_BEARER_TOKEN`, falling back to
  `IC_MS_BEARER_TOKEN`, for ID-MS operations; `IC_MS_BEARER_TOKEN` otherwise).
- `buildRequest` writes it onto the request object it returns
  (`src/tools/operation-dispatcher.ts:453-455`).
- That object is returned to the caller from three places in
  `handleDispatchIntentToolInner`: the `needs_confirmation` preview
  (`dispatch-intent.ts:400-405`), the dry-run and non-dispatched outcomes
  (`:466-474`) and the executed outcomes (`:537-549`).
- MCP puts the whole result in `content` and `structuredContent`
  (`src/interfaces/mcp.ts:328-331`); `POST /api/v1/nlp/dispatches` returns the same
  result. A dry run of a read is enough to see the token, so no write, no
  confirmation token and no `override` is needed.

Issue #238 reports this with a throwaway unit test (`fetch` stubbed, fake env value):
a `needs_confirmation` response contained
`"headers":{"Content-Type":"application/json","Authorization":"Bearer FAKE-SERVICE-BEARER"}`.
The new tests in this change pin it red before the fix.

The one place the header is needed is the outbound HTTP call, not the response. The
outbound call does not depend on the returned object carrying it:
`executeRequest` (`src/clients/intent-management-client.ts:39-44`) adds
`Authorization` from `imClientOptions.bearerToken` (`dispatch-intent.ts:506`, the same
token as `:326-329`) when the request has none.

nlp-ms authentication is one shared static `NLP_MS_AUTH_TOKEN`, enforced only when that
variable is set, so a caller of nlp-ms is not necessarily a trusted caller of IC-MS and
ID-MS. Whether the leaked token is usable from the caller's network was not checked.

## What Changes

- A new pure helper `redactRequestForCaller(request)` in
  `src/tools/operation-dispatcher.ts` returns a **copy** of a `DispatchRequest` with the
  `Authorization` header removed, matched case-insensitively. Method, path, body and the
  other headers (`Content-Type`) are kept; the `headers` object is always present
  because the output schema requires it. The input is never mutated: the outbound call
  receives the same object reference (`dispatch-intent.ts:517`, `:520`).
- `handleDispatchIntentTool` (`dispatch-intent.ts:580-606`), the single public exit of
  the tool, applies it to `result.request` before returning. That covers
  `needs_confirmation`, dry run, non-dispatched, `dispatched`, `rejected` and any
  `request` a later change adds, without touching the three construction sites.
- **Behaviour change (no schema change).** No `request` returned to a caller carries an
  `Authorization` header. The request that is **sent** to IC-MS and ID-MS is unchanged:
  method, path, body, `If-Match` handling and `Authorization` are what they were.
- No change to `buildRequest`, the four dispatcher handlers, `executeRequest`,
  `executeConditionalRequest`, the audit record (it stores the response body, not the
  request), the input and output schemas, the MCP tool description, the REST and MCP
  shapes, the confirmation token, `dryRun`, `override`, or the readiness checks.
- Operator follow-up outside the code, recorded in `design.md` and the changelog
  fragment: rotate `IC_MS_BEARER_TOKEN` and `ID_MS_BEARER_TOKEN` if callers beyond
  trusted ones have had access to nlp-ms.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `dispatch-confirmation-gate`: adds the requirement that the `request` returned to the
  caller carries no credential on any outcome while the outbound request still does;
  rewords the requirement that an honest dispatch sends "the same request as before" so
  it speaks of the sent request, and says the returned request is the same minus
  `Authorization`.

## Impact

- `src/tools/operation-dispatcher.ts`: new exported `redactRequestForCaller` next to
  `buildRequest`.
- `src/tools/dispatch-intent.ts`: one import and a few lines in
  `handleDispatchIntentTool`; the comment at `:313-320` about when `executeRequest`
  applies its own token is reworded if it reads as a claim about the returned request.
- Not touched: `src/clients/intent-management-client.ts`, `src/interfaces/*`, the
  catalogue, the prompts, `src/tools/confirmation-tokens.ts`, `override` and token
  handling.
- Callers: no client reads `request.headers` from a response (no GUI directory, no
  consumer in `packages/`, `scripts/`, `eval/`, `examples/` or `schema/openapi.json`).
  A client that previewed `request.headers.Authorization` loses it; nothing in this
  repository does.
- Tests: assertions on the **returned** request change (`dispatch-intent.test.ts`,
  `dispatch-intent-signed-body.test.ts`); assertions on the **outbound** `fetch` call
  stay (`dispatch-intent-execution.test.ts`, `intent-management-client.test.ts`).
  `operation-dispatcher.test.ts` asserts dispatcher output, which still carries the
  token internally, and does not change. A new unit file and one new integration file
  pin both halves. The integration tests named in #238 (`intent-resolution-4`,
  `intent-edge-cases-2`) do not assert the returned header and are not changed.
- Docs: one sentence in `docs/analysis/intent-resolution-pipeline.md` and
  `docs/nlp-natural-language-guide.md`; changelog fragment
  `changelog.d/dispatch-intent-strip-bearer-from-returned-request.bugfix.md`.
- Out of scope: `override:true` minting a token for any body and token replay (issue
  #237); the archived `dispatch-bind-request-to-signed-body` change, whose open question
  recorded this defect (`design.md:304`) and which is not edited; MCP tool description
  and schema changes; rotating the tokens.
