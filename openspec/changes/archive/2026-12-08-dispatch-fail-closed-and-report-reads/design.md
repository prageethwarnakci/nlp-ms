## Context

Line numbers are at `main` `c6ca6fd0`, before this change's edit. Engram `architecture/dispatch-target-id-path-segment` (#920) holds
the encoding rule (`fillPath` encodes one segment and refuses what encoding cannot fix). Engram `architecture/dispatch-target-id-gaps`
(#937) holds the rule that nothing is refused after a confirmation token was issued, and records two of the gaps closed here (the
report reads, `target.id` over MCP).

**Where a dispatch's base URL comes from.** `handleDispatchIntentToolInner` builds `imClientOptions` only on the real-send path,
after the token was verified and the request built (`src/tools/dispatch-intent.ts:657-662`): an ID-MS operation uses
`ID_MS_BASE_URL || IC_MS_BASE_URL || 'http://localhost:3000'`, an IC-MS one `IC_MS_BASE_URL || 'http://localhost:3000'`.
`executeRequest` repeats the default (`src/clients/intent-management-client.ts:36`). `executeConditionalRequest` calls
`executeRequest` for both its GET and its write (`:150`, `:166`). The service is the catalogue's (`dispatch-intent.ts:437`).
`resolveIntent` reads neither variable (#321). The `/intentManagement/v5/*` proxy routes pass `process.env.IC_MS_BASE_URL || ''`
(`src/interfaces/rest-api.ts:411-422`) and answer 503 for an empty one, with no fallback from ID-MS to IC-MS
(`tests/unit/interfaces/rest-api-proxy-unset-base-urls.test.ts`). Who sets the variables: the chart, only when its value is
non-empty (`charts/templates/deployment.yaml:105-112`); `scripts/deploy-dev-complete.sh:391-392`; `scripts/nlp-ms.nu:216-217`;
`tests/integration/infrastructure/run-integration-tests.sh:1884`.

**How the MCP target loses `id`.** `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA.operation.target` is `z.object({ intentId, draftId, specId })`
(`src/tools/intent-resolution.ts:301-305`). `DISPATCH_INTENT_TOOL_INPUT_SCHEMA.resolveResult` is
`z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA).partial().passthrough()` (`dispatch-intent.ts:79-83`). `.passthrough()` applies to the
top level only; the nested `target` object strips unknown keys, and the MCP SDK hands the handler the parsed value. `id` reaches a
resolveIntent result from an AI answer: the shape check keeps it (`TARGET_ID_KEYS`, `src/tools/operation-classifier.ts:534`).
`targetIdOf` reads `id` first (`operation-dispatcher.ts:70-72`).

**How a path is filled today.** `TARGET_ID_PLACEHOLDER = /\{(?:id|draftId)\}/` (`operation-dispatcher.ts:77`). `fillPath(base,
template, targetId)` encodes one id with `pathSegmentOf` and replaces `{id}` and `{draftId}` (`:177-183`). `buildConfirmationBody`
passes `targetIdOf(target) || ''` (`:52`); every handler passes `targetIdOf(params.target)` (`:341`). `UNFILLED_PLACEHOLDER`
(`:164`) matches any other placeholder, and `dispatchOperation` refuses such a path with `UNSUPPORTED_OPERATION` before routing
(`:328-338`). The catalogue has exactly two: `/intent/{intentId}/intentReport` and `/intent/{intentId}/intentReport/{id}`, both
`read`, in scope, `x-requires-target: true` (`catalogue/intent-operations.openapi.yaml:152-190`). The missing-id refusal lives in
three places: `dispatchIntent` (`targetIdMissing`, `dispatch-intent.ts:508-514`), `dispatchRead` (`operation-dispatcher.ts:493-501`),
and the conditional and destructive handlers (`:430-439`, `:548-557`) with two messages of their own.

**How resolveIntent names a read.** `classifyOperation`'s read branch (`operation-classifier.ts:281-285`) gives `getIntent` with the
id after "intent", or `listIntents`. `extractIdAfter` (`:190-200`) returns the first id-like token after the first occurrence of the
noun. "show reports for intent int-1" is classified today as `getIntent { intentId: "int-1" }`, a read of the intent, not of its
reports. The deterministic path resolves a read with an id without the knowledge base (`intent-resolution.ts:4140-4145`, which
checks `intentId`, `draftId` and `specId`, not `id`). When both paths resolve a read, the merge takes the deterministic operation
object (`intent-resolution.ts:2686-2706`). The `TARGET_ID_REQUIRED` branch asks `!targetIdOf(target)` (`:4908-4924`).

## Goals / Non-Goals

**Goals**
- A dispatch to a service with no base URL is refused, says which variable to set, builds nothing and sends nothing.
- An `id` resolveIntent returns reaches `dispatchIntent` over MCP, and the refusal for a missing id names every key that counts.
- "reports for intent int-1" and "report rep-2 of intent int-1" dispatch the report reads to the right path; without the ids they
  are refused, as today, and never ready.
- Every dispatch that works today with the base URLs set works unchanged: same paths, bodies and tokens.

**Non-Goals**
- No change to `resolveIntent`'s `dispatch.ready` for an unset base URL (the decision keeps it unchanged).
- No change to the proxy routes, the REST paths, the audit schema or the token format.
- No new target key (`reportId`); no change to `targetIdOf`; no change to the AI prompt (D6).
- No edit to #237's region (override, confirmation and bootstrap flow, `dispatch.verdict`) or to #236/#326/#327's regions.

## Decisions

### D1. The refusal comes after the posted-input checks and before anything is built, in every mode

`dispatchIntent` reads the base URL of the operation's catalogue service right after the `MISSING_TARGET_ID` check
(`dispatch-intent.ts:508-514`) and before `buildConfirmationBody` (`:525`). Unset or empty, it returns `status: "error"`,
`error.code: "BASE_URL_NOT_CONFIGURED"` and a message naming the variable: `IC_MS_BASE_URL` for an IC-MS operation;
`ID_MS_BASE_URL` and the fallback `IC_MS_BASE_URL` for an ID-MS one. The log line names the service and the variable, nothing
posted. The same value is the `baseUrl` of the real send, so the check and the send cannot disagree. The fallback order is
unchanged (`ID_MS_BASE_URL || IC_MS_BASE_URL`).

Why every mode, dry runs and previews included:
- The `needs_confirmation` preview and the override bootstrap sign a token. A token for a request that is then refused for its
  base URL is the "refused after the token" pattern #937 removed.
- A dry run builds the request the real call would send (#285); with no base URL there is no real call to preview.
- One refusal, at one place, for one reason: the operator sees it on the first call, whatever the caller asked for.

Why after the posted-input checks: the refusals that depend only on what the caller posted (`INVALID_INPUT`, `NO_OPERATION`,
`OVERRIDE_NOT_ALLOWED`, `DISPATCH_NOT_READY`, `INVALID_TARGET_ID`, `MISSING_TARGET_ID`) keep their answers and their audit rows, so
no existing refusal changes. The override acceptance fact (`trail.overrideAccepted`) is set before, as today.

Why `status: "error"`: it is the dispatcher's status for what the service cannot do (`UNKNOWN_OPERATION`, `UNSUPPORTED_CLASS`,
`UNSUPPORTED_OPERATION`); `needs_renegotiation` would tell the caller to change the request, which cannot help. The status enum and
`error.code` (a free string) are unchanged, so no schema changes.

Alternatives:
- (a) Refuse only the real send. The bootstrap token and the preview would be issued for a request that is then refused.
- (b) Mark `dispatch.ready: false` in resolveIntent. The decision keeps resolveIntent unchanged; the operator would also lose the
  message that names the variable.
- (c) Refuse first, before the posted-input checks. Every refusal test for a malformed call would then need a base URL, and a
  caller error would be reported as a server error.

### D2. `executeRequest` needs a base URL; it throws without one

`ClientOptions.baseUrl` becomes required, and `executeRequest` throws a `TypeError` naming the gap before it builds a URL or calls
`fetch`. #321 showed that removing one default alone changes nothing; this one removes the second and makes a missing base URL a
compile error for a new caller. A throw, not an `ExecutionResult`: every status the client returns is an HTTP status the caller
interprets (a 500 reads `submission_uncertain`, "caller must decide retry"), and nothing was submitted. `dispatchIntent` never
reaches the throw (D1); a future caller that did would get `INTERNAL_ERROR` from its outer catch, with nothing sent.

### D3. `id` joins the operation `target` in `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`

`target: z.object({ id: z.string().optional(), intentId, draftId, specId })`. It is optional and additive: every result valid
before is valid after. It is the explicit MCP schema change decision 2 names: `resolveIntent`'s output schema declares a key its
results already carry, and `dispatchIntent`'s input parse keeps it. `.passthrough()` on `target` was not used: it would let any key
through, and the dispatcher reads only these four. `OperationTarget` (`operation-classifier.ts:98-102`) gains `id?: string`, so
the type says what `targetIdOf` reads.

### D4. One missing-id message, one missing-id check

`MISSING_TARGET_ID_MESSAGE` names the four keys `targetIdOf` reads, in its order, and the report reads' two keys (D5). The check
moves from `dispatchRead` and the conditional and destructive handlers to `dispatchOperation`, after `UNFILLED_PLACEHOLDER` and
before routing, through `targetIdMissing` (the function `dispatchIntent` already asks). A create's path has no placeholder, so it is
never asked. The outcome (`needs_renegotiation`, `MISSING_TARGET_ID`, no request) is unchanged for every class; only the
conditional and destructive message text changes, to the one that names every key.

### D5. In a path that names `{intentId}`, each placeholder is filled from the target key of its own name

One function, `pathIds(template, target)`, says which id fills each placeholder:
- a template with `{intentId}` (the report reads): `{intentId}` ← `target.intentId`, `{id}` ← `target.id`;
- any other template with `{id}` or `{draftId}`: that placeholder ← `targetIdOf(target)`, as today.

`fillPath`, `targetIdPathProblem` and `targetIdMissing` read it, and every id goes through `pathSegmentOf` (the same encoding and
the same refusals: a non-string, `.`, `..`, an unpaired surrogate). So a report read with an id that cannot be a segment gets
`INVALID_TARGET_ID`, one that lacks an id gets `MISSING_TARGET_ID`, and one with both is built and sent, in every mode. The report
reads are reads, so no token is signed for them; a dry run builds the same GET as the real read (`dispatchRead`).

Why the key of the placeholder's own name, and not `targetIdOf` for `{id}`: `targetIdOf` falls back to `intentId`, so `{ intentId:
"int-1" }` would fill both placeholders, giving `/intent/int-1/intentReport/int-1`, a report the caller never named. Why `id` for
the report id:
- it is the path's own name for the placeholder (`/intentReport/{id}`), and the catalogue declares it as the parameter `id`;
- decision 2 makes `id` survive MCP, so the report id round-trips with no further schema change;
- the shape check, the corroboration and `targetIdOf` already read `id`.

Alternatives: (a) a new `target.reportId`: one more MCP schema change that no decision names, and four readers that would need to
learn it; (b) `draftId`: a different resource's name. `UNFILLED_PLACEHOLDER` stays as a backstop: it now matches no catalogue path,
and a future template with another placeholder is still refused, never sent with it. `targetIdOf` is unchanged; the audit row's
`target_id` and the override log's `targetId` read it, so for `getIntentReport` they hold the report id, and the intent id is in
`request_path`.

### D6. The deterministic classifier names the report reads

In the read branch of `classifyOperation`, a request that names reports (`report`, `reports`, `intent report(s)`,
`intentReport(s)`) is a report read:
- the report id is the id-like token after "report" (`extractIdAfter`); with one, the operation is `getIntentReport`, else
  `listIntentReports`;
- the intent id is the id-like token after "intent", read with the report noun removed, so "intent report rep-2" does not hide
  "of intent int-1" (`extractIdAfter` reads only the first occurrence of its noun);
- the target carries the ids that were found: `{ intentId, id }`.

`confidence: 1.0` and `reason: "defined"`, as every other explicit read. The id rules are `extractIdAfter`'s (#284: at least three
characters, no trailing `.`, id-like). Requests without the noun are unchanged.

resolveIntent then needs two edits, both one condition:
- the read early return (`intent-resolution.ts:4141`) asks `targetIdOf(operation.target)`, so a report read that names only its
  report id resolves without the knowledge base, like any read that names an id;
- the `TARGET_ID_REQUIRED` condition (`:4915`) asks `targetIdMissing(operation, target)`. For every operation whose path has one
  placeholder this equals `!targetIdOf(target)` (each `x-requires-target` operation has one); for a report read it also asks for
  the intent id, and for `getIntentReport` the report id. So a report read without its ids is asked for them and never made ready,
  and no ready result is refused by `dispatchIntent` for a missing id.

The AI prompt is not changed. When both paths resolve a read, the merge treats any two reads as agreeing and takes the
deterministic object (`intent-resolution.ts:2686-2706`), so an AI that answers `getIntent` for "reports for intent int-1" still
gives `listIntentReports { intentId: "int-1" }`. An AI that names a report read itself is accepted by the shape check (the
operations are catalogued) and corroborated only when the deterministic classifier names the same read with the same ids
(`aiOnlyResultIsCorroborated`).

### D7. The audit row's path keeps #295's bound

`request_path` and the `Executing dispatch request` entry go through `recordedRequestPath` (1280 characters, a prefix) as before. A
report path has two ids; the template without them is 42 characters (`/intentManagement/v5/intent//intentReport/`), so a path is
whole when its two encoded ids total at most 1238 characters: every pair of ids resolveIntent writes (unreserved ASCII) up to 619
characters each. Two hand-posted 128-character ids of three-byte characters encode to 2304 characters and are cut, still a prefix.
The comment of `MAX_RECORDED_REQUEST_PATH_LENGTH` and the requirement say so. Raising the bound to 2560 would keep that pair whole;
it was not done because the brief asks for #295's bound and the cut only affects hand-posted non-ASCII ids, whose `target_id` is
also cut.

## Risks / Trade-offs

- [A deployment with an unset base URL relied on something listening on `localhost:3000`] → It now gets `BASE_URL_NOT_CONFIGURED`
  on every dispatch until it sets `IC_MS_BASE_URL` / `ID_MS_BASE_URL`. The chart, the dev deployer and the integration runner set
  both; the changelog fragment says so. The local `npm run test:integration:server` script sets neither: a dispatch through it was
  sent to port 3000, where nothing listens, and is now refused (it never succeeded).
- [A dry run or a preview with an unset base URL used to answer] → It is now refused (D1). A caller that only previews gets the
  configuration error early instead of a token it cannot use.
- [A request that names reports was classified `getIntent` and dispatched to the intent] → It is now the report read the user
  asked for. No test, eval row or prompt example used such a phrasing.
- [A hand-posted `getIntentReport` with only `{ intentId }`, or only `{ id }`] → `MISSING_TARGET_ID`, nothing sent (it was
  `UNSUPPORTED_OPERATION` before). With both ids it is sent.
- [IC-MS decodes `%2F` in an id before it routes] → #920's known limitation, unchanged; it now covers the report reads' two ids too.
  No id resolveIntent writes needs encoding.

## Migration Plan

No data migration. Set `IC_MS_BASE_URL` (and `ID_MS_BASE_URL` for ID-MS) wherever dispatch is used. Rollback: revert the commit;
the defaults return, and the report reads are refused with `UNSUPPORTED_OPERATION` again. Tokens are unaffected either way: no
signed path or body of an existing operation changes, and the report reads are never signed.

## Open Questions

(none)
