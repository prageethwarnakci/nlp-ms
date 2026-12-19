## Context

Line numbers are at `HEAD f6da3ba2`, before this change's edit.

**The builder.** `fillPath(basePath, template, targetId)` (`src/tools/operation-dispatcher.ts:73-75`) returns
`` `${basePath}${template}`.replace('{id}', targetId).replace('{draftId}', targetId) ``. It is called by `buildConfirmationBody`
(`:50`, the `path` the confirmation token signs, with `targetIdOf(target) || ''`) and by the dispatcher's handlers: conditional
(`:310`, `:323`, `:335`), read (`:364`, only when an id is present) and destructive (`:403`, `:416`, `:427`). The issue names five
callers; the three destructive ones are the other three. `targetIdOf` (`:68-70`) is the first truthy of `id`, `draftId`,
`intentId`, `specId`, of any type.

**Where the path is signed, compared and sent.** `resolveIntent` signs `buildConfirmationBody(...)` inside a `try` whose `catch`
sets `dispatch: { ready: false }` (`src/tools/intent-resolution.ts:4595-4611`). `dispatchIntent` takes the posted
`dispatch.confirmationBody` when the result says `ready`, or builds one from the posted operation (`dispatch-intent.ts:477-479`,
which is also the `override: true` bootstrap, signed at `:493`); verifies the token over the canonical form (`:517-520`); rebuilds the
body from the posted operation and refuses a difference with `CONFIRMATION_MISMATCH` (`:539`); builds the request with
`dispatchOperation` from the signed target (`:549-559`); and refuses once more when the request's method or path is not the
signed one (`differingRequestParts`, `:591`, `operation-dispatcher.ts:136-142`). A read is not signed: `needsConfirmation` is
false for a catalogue `read`, and the request is built from the posted target. Writes whose path takes an id all have
`x-if-match: true` and are sent through `executeConditionalRequest`, which first matches the path against
`/\/(intent|intentSpecification)\/(?:draft\/)?([a-zA-Z0-9-]+)$/` and answers `400` itself when it does not match
(`src/clients/intent-management-client.ts:130-132`). Reads go through `executeRequest`, which sends `` `${baseUrl}${path}` `` to
`fetch` as it is (`:36-52`).

**What the catalogue says an id is.** Every path parameter is `schema: { type: string }`, with no pattern
(`catalogue/intent-operations.openapi.yaml:78-82` and the other path items). IC-MS and ID-MS own the id format.

### Every source of a target id that reaches `fillPath`

| Source | Where the id is written | How it is constrained today | Reaches |
|---|---|---|---|
| S1. Deterministic extraction | `extractIdAfter` (`operation-classifier.ts:187-198`) on the lower-cased, emoji-stripped query; `classifyOperation` puts it in `target.intentId` or `target.draftId` (`:249-250`, `:279-281`, `:286-298`, `:310-311`) | a string matching `[a-z0-9][\w.-]{2,}` (ASCII, no `/ ? # % $ {`, never `.` or `..`, first character alphanumeric) that looks like an id; **no maximum length** (the probe's 70-character id is extracted) | the path `resolveIntent` signs; then, through the result the caller posts back, every `dispatchIntent` path |
| S2. AI answer on `resolveIntent` | the model's `operation.target` | since #273, `checkAiOperationObject` / `checkTarget` (`operation-classifier.ts:570-586`, `:605`) keeps an id only if it is a string of 1-64 characters matching `^[A-Za-z0-9][A-Za-z0-9._-]*$` (`:538`), and removes the rest | same as S1; a merge (`pickTarget`) only chooses between S1 and S2 |
| S3. The caller's posted `operation.target` on `dispatchIntent` | the client | **MCP:** `intentId`, `draftId`, `specId` must be strings (`intent-resolution.ts:285-289`), any content, `id` is stripped by the schema. **REST** (`POST /api/v1/nlp/dispatches`, `rest-api.ts:389`): no schema at all (`handleToolExecution`, `:667`), so any JSON value under any of the four keys | the dry-run request, the `needs_confirmation` preview, a real read (no token), the rebuilt body that is compared (`:539`) |
| S4. `override: true` on a not-ready result | the caller, as S3 | as S3; the bootstrap signs whatever target is posted (`:477-493`) | a token over the caller's own path; a real write after the round trip |
| S5. The posted `dispatch.confirmationBody` | issued by S1/S2 (`resolveIntent`) or S4 (bootstrap); posted back by the caller | HMAC-verified, never rebuilt; its `target` is what a verified write is built from (`:549-559`), and the sent path must equal its `path` (`:591`) | the sent path of a verified write, through the same builder |
| (dormant) `normalizeAIOperation` / `cleanTarget` | `operation-classifier.ts:362-370`, `:672` | any non-empty string | not live: only `classifyOperationAI` uses it, and only `src/evaluation/run-operation-classification.ts` calls that |

So every id `resolveIntent` can sign today (S1, S2) is ASCII from `[A-Za-z0-9._-]`, starts alphanumeric, and is never `.` or
`..`. Only S3/S4 (and S5 for a body S4 signed) can carry anything else.

### Probe (unmodified code)

A throwaway test through the real `handleDispatchIntentTool` with `fetch` stubbed and the audit write mocked, for each id: S1 and S2
directly (`classifyOperation('delete intent <id>')`, `checkAiOperationObject`), then S3 on `deleteIntent` and `getIntent` with
`dryRun: true` (the path built, and the path `new URL()` makes of it), a real `getIntent` posted `ready: true` (what `fetch`
received), S4 (`override: true` bootstrap, then the real delete with the bootstrapped token) and S5 (a body built and signed the way
`resolveIntent` does, then the real delete). "Wire" is what `new URL('http://ic-ms:3000' + path)` makes of the path, which is what
`fetch` sends.

| Id | S1 / S2 | Dry-run path built | Wire (dry run) / real read sent | S4 bootstrap token; real write | Token issued at resolve (S5) |
|---|---|---|---|---|---|
| `int-1234` (honest) | kept / kept | `/intentManagement/v5/intent/int-1234` | same / `GET .../intent/int-1234` | issued; `GET`+`DELETE .../int-1234` | verifies; same requests |
| `a/b` | none / dropped | `.../intent/a/b` | same / `GET .../intent/a/b` | issued; refused by the client regex (`400`, `rejected`) | verifies; refused by the client regex |
| `..` | none / dropped | `.../intent/..` | `/intentManagement/v5/` / `GET /intentManagement/v5/` | issued; client regex | verifies; client regex |
| `.` | none / dropped | `.../intent/.` | `/intentManagement/v5/intent/` / `GET .../intent/` (the list) | issued; client regex | verifies; client regex |
| `../../admin/x?y=1` | none / dropped | `.../intent/../../admin/x?y=1` | `/intentManagement/admin/x?y=1` / `GET /intentManagement/admin/x?y=1` | issued; client regex | verifies; client regex |
| `a?y=1` | none / dropped | `.../intent/a?y=1` | same / `GET .../intent/a?y=1` | issued; client regex | verifies; client regex |
| `a#b` | none / dropped | `.../intent/a#b` | same / `GET .../intent/a` (the fragment is not sent) | issued; client regex | verifies; client regex |
| `a%2Fb` | none / dropped | `.../intent/a%2Fb` | same / `GET .../intent/a%2Fb` | issued; client regex | verifies; client regex |
| `a b` | none / dropped | `.../intent/a b` | `.../intent/a%20b` / `GET .../intent/a%20b` | issued; client regex | verifies; client regex |
| `ü-1` | none / dropped | `.../intent/ü-1` | `.../intent/%C3%BC-1` / same | issued; client regex | verifies; client regex |
| `int-1\n`, `int\t-1` | none / dropped | the id as written | `.../intent/int-1` / `GET .../intent/int-1` (another resource) | issued; client regex | verifies; client regex |
| `int-\ud800` (lone surrogate) | `int-` / dropped | the id as written | `.../intent/int-%EF%BF%BD` / same | issued; client regex | verifies; client regex |
| `` $` `` | none / dropped | `.../intent//intentManagement/v5/intent/` | same / same | issued; client regex | verifies; client regex |
| `x{draftId}` | none / dropped | `.../intent/xx{draftId}` | `.../intent/xx%7BdraftId%7D` / same | issued; client regex | verifies; client regex |
| `''` (empty) | none / none | delete: `MISSING_TARGET_ID`; get: `.../intent/{id}` | get: `GET .../intent/%7Bid%7D` | issued over `.../intent/`; `MISSING_TARGET_ID` | `MISSING_TARGET_ID` |
| 70-character `int-aaa…` | kept / dropped | the id | same / same | issued; dispatched | verifies; dispatched |
| `1234` (number, REST) | - / dropped | `.../intent/1234` | same / same | issued; dispatched | verifies; dispatched |
| `{a:1}` (object, REST) | - / dropped | `.../intent/[object Object]` | `.../intent/[object%20Object]` / same | issued; client regex | verifies; client regex |

Read with the issue:

1. The issue's item is real, and on the read path it is live: with no token and the caller's own readiness flag, a target id
   sends a `GET` with the service bearer token to any path on the IC-MS or ID-MS host, and the response comes back to the caller.
2. Not only `/`, `..`, `?`, `#`: a tab, a newline or a lone surrogate also make the request name another resource, `$` patterns are
   expanded by `replace`, and a `{draftId}` in the id is filled by the second `replace`.
3. Writes never reached the wire with an odd path, but only because the client's regex refuses them after the token was issued and
   the preview showed the odd path. That regex also refuses honest ids the extractor writes (`draft_77`, `ispec.v1`); see
   Follow-ups.
4. A token issued at resolve still verifies for every id, because the builder at resolve time and at dispatch time is the same
   function. The question for this change is a token issued by the old builder and dispatched by the new one (D4).

## Goals / Non-Goals

**Goals**
- One id fills one path segment, for every source, at the one place a path is built.
- An id no encoding can make one segment is refused with a controlled error before anything is signed, verified or sent.
- An honest id (every id S1 and S2 can write) gives a byte-identical path, signed body and token.
- A token signed before the deploy is either dispatched to the same path or refused, never sent to another path.

**Non-Goals**
- No REST path or shape change, no MCP tool schema change, no change to the token format or to which operation is dispatched.
- Not the client's id regex (`intent-management-client.ts:130`), not the unfilled `{intentId}` placeholder of the two report
  paths, not a read with no id (`GET .../intent/{id}`), not the unbounded posted target id in the audit row and override log line.
  All are Follow-ups.
- Not an authorization change: a caller may still name any id; the id is now one segment.
- No change to `src/tools/intent-resolution.ts` or `src/tools/operation-classifier.ts` (other units own them this round).

## Decisions

### D1. Encode, and refuse only what encoding cannot make one segment

| Option | `/ ? # % space` tab/newline, `$`, `{` | `.` / `..` | Non-string, lone surrogate | Honest ids | Ids the backend may issue outside #273's shape |
|---|---|---|---|---|---|
| (a) Encode only (`encodeURIComponent`) | one segment | **still dot segments**: `encodeURIComponent` leaves `.`, and the URL parser resolves `.`, `..` and `%2e` spellings | non-string: `String(x)` encoded (`%5Bobject%20Object%5D`); lone surrogate: **throws `URIError`** (an `INTERNAL_ERROR`) | identical | one segment |
| (b) Refuse outside #273's shape (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, at most 64) | refused | refused | refused | **a deterministic id over 64 characters, which dispatches today, is refused** | refused |
| (b') (b) without the 64 bound | refused | refused | refused | identical | refused |
| (c) **Chosen: encode, and refuse a non-string, `.`, `..` and a string `encodeURIComponent` cannot encode** | one segment | refused | refused | identical | one segment |

Why (c):
- Encoding is what makes the builder correct for any string, from any source, now or later. It is the identity on every id S1 and S2
  can write (all characters unreserved), so nothing honest changes.
- Encoding alone (a) is not enough: the probe shows `..` reaching `GET /intentManagement/v5/` and `.` reaching the list; their
  percent-encoded spellings are dot segments to the URL parser too, so they must be refused. A lone surrogate makes
  `encodeURIComponent` throw, so it must be refused before encoding or it becomes an uncontrolled error. A non-string has no id text
  of its own (`[object Object]`, `a,b`); the schema and `OperationTarget` say string, and #273 drops one at ingress for the same
  reason. A number is refused too: no source writes one, and the probe's `1234` is a REST caller's hand-written value.
- A fixed shape (b, b') adds no path safety over (c): after encoding, the only ids that are not one segment are the ones (c) refuses.
  What it adds is refusals: of ids the catalogue allows (`type: string`) and the backend, not nlp-ms, defines; and with the 64 bound,
  of an extractor id that works today. #273 applies its shape at AI ingress, where the text is the model's; the builder serves every
  source and is the wrong place to restate one source's ingress rule.

The empty string stays "no id": `targetIdOf` already skips it, a write without an id is `MISSING_TARGET_ID`, and
`buildConfirmationBody` keeps its empty segment (an existing requirement: "A target with no id keeps an empty id segment in the
signed path"). Only an operation whose catalogue path takes `{id}` or `{draftId}` is checked: a create or a list with an odd target
builds the same path as before and is not refused for an id it does not use.

`replace` is given a function, so a `$` in a segment could never be read as a pattern. `encodeURIComponent` never writes `$`, so
this changes no output; it keeps the next change to the encoder from reintroducing the `` $` `` case.

### D2. Where the refusal happens, and what the caller sees

- `fillPath` refuses (throws `TargetIdPathError`, whose message names the problem class, never the id) when the template takes an id
  and the id cannot be one segment. It is the only place a path is built, so no path with a dot segment or an unencoded id can be
  built anywhere.
- `dispatchOperation` checks the target before it routes (`targetIdPathProblem`), and returns `status: "needs_renegotiation"`,
  `reason` and `error.code` `"INVALID_TARGET_ID"`, a fixed message, and no request, the same shape as its `MISSING_TARGET_ID`.
  Its handlers therefore never reach the throw.
- `dispatchIntent` runs the same check on the posted operation immediately before it builds or takes the confirmation body (before
  `:477`), so the bootstrap (`:477-493`) and the comparison rebuild (`:539`), which call `buildConfirmationBody`, never throw on a
  posted id (a throw there is caught by the handler's outer `catch` as `INTERNAL_ERROR`). The result has the dispatcher's shape:
  `status: "needs_renegotiation"`, the catalogue's operation and class, `reason` and `error.code` `"INVALID_TARGET_ID"`. One `warn`
  line carries the request id, the catalogue operation name and the problem class (`not_a_string`, `dot_segment`,
  `unpaired_surrogate`), never the id. It runs after the override and readiness checks, so their order and the override audit fact
  are unchanged.
- `resolveIntent` (`intent-resolution.ts:4595-4611`, unchanged) already treats a throw from `buildConfirmationBody` as "not
  dispatch-ready". No id S1 or S2 can write is refused, so this is a backstop that fails closed; it is not reached today.

Why `needs_renegotiation` and not `rejected` or `INVALID_INPUT`: the dispatcher already says `needs_renegotiation` /
`MISSING_TARGET_ID` when the target cannot fill the path, and the remedy is the same (name the resource); `rejected` is used for a
token or override refusal and for a downstream 4xx.

### D3. What an honest id gives, byte for byte

For an id of `[A-Za-z0-9._~!*'()-]`, `encodeURIComponent` returns its input, so `fillPath` returns the string it returned before,
`buildConfirmationBody` the same object, and `signConfirmation` the same token. Every id S1 and S2 write is in that set. Pinned by
tests: the extractor's and #273's ids through every catalogue operation, the existing signed-body and round-trip tests unchanged,
and a hand-written pre-change body for an honest id dispatching the same requests.

### D4. A token signed before the deploy and dispatched after it

The confirmation body carries the path as text, and the token is an HMAC over it. After the deploy:

- **Honest id** (every id `resolveIntent` can have signed): the new builder returns the same path, the posted body verifies, the
  rebuilt body is equal, and the same request is sent. Nothing a client holds stops working.
- **An id that now encodes differently** (`a b`, `a/b`, `ü-1`, ...; only S4 or a hand-built result could have produced such a
  body): the posted body still verifies (its own text was signed), the body rebuilt from the posted operation has the encoded path,
  and `differingConfirmationParts` refuses with `CONFIRMATION_MISMATCH` naming `path`; nothing is sent. If the result is posted
  not-ready (the bootstrap path), the body is rebuilt with the encoded path and the old token does not verify: `INVALID_TOKEN`.
- **`.`, `..`, a non-string or a lone surrogate:** `INVALID_TARGET_ID` before the token is looked at.
- **Never a different path:** a verified write is built from the signed target by the same builder, and `differingRequestParts`
  requires the built path to equal the signed path immediately before sending. Even if the comparison above were removed, an old
  body with a raw path cannot be sent to the encoded path, or the reverse.
- **Rollback** (revert after the deploy): a token the new code issued for an honest id is the old token; one it issued for an odd id
  (S4 only) carries the encoded path, which the old builder does not rebuild, so it is refused with `CONFIRMATION_MISMATCH` too.

Tests post hand-written old-format bodies (raw path, as the old builder wrote them) for an odd id and an honest id, through both the
ready and the not-ready route.

## Risks / Trade-offs

- [A downstream proxy or server decodes `%2F` (or `%2E%2E` inside a segment) before it routes, and so turns one encoded segment back
  into several] → Not something the request can control; RFC 3986 makes `%2F` data. No id `resolveIntent` writes contains one; only a
  caller's own target can. Documented as a known limitation, and the follow-up on the client regex would also cover it for reads if
  that guard is ever widened to them.
- [A client relied on a non-string id over REST (`1234`) or on `.`/`..`] → Neither is written by any source; the MCP schema already
  rejects a non-string. The refusal is a controlled `INVALID_TARGET_ID` with a message that says what an id must be.
- [A read with an odd id now reaches a different (encoded) URL, and IC-MS answers 404 instead of the resource the raw path named] →
  That is the fix: the raw path named a resource the id did not.
- [A token issued before the deploy for an odd id stops working] → It is refused (`CONFIRMATION_MISMATCH` / `INVALID_TOKEN`), and the
  message says to resolve again; only S4 or a hand-built result could have produced one.
- [Merge conflict with #275 (`intent-resolution.ts`, `operation-classifier.ts`)] → This change edits neither file.
- [`TargetIdPathError` is thrown at resolve time in some future source and silently withholds dispatch] → The existing `catch` logs
  a warning with the message (the problem class, no id) and sets `ready: false`; a unit test pins that the message carries no id.

## Migration Plan

No migration: no schema, REST path, environment variable or database change. Tokens for honest ids carry over unchanged (D4).
Rollback is reverting the change; the builder then writes raw ids again, and tokens issued in between for odd ids are refused, not
redirected (D4).

## Follow-ups (found, not fixed here)

- `executeConditionalRequest`'s id regex (`intent-management-client.ts:130`, `[a-zA-Z0-9-]+$`) refuses honest ids the extractor writes
  with `_` or `.` (`draft_77`, `ispec.v1`), answering `400` itself after the token was issued. It does not cover reads.
- `/intent/{intentId}/intentReport` and `/intent/{intentId}/intentReport/{id}` (`listIntentReports`, `getIntentReport`, in scope in the
  catalogue): `fillPath` never fills `{intentId}`, so a dispatched request carries the literal placeholder.
- A read whose path takes an id, posted with none, is sent as `GET .../intent/{id}` (`dispatchRead`, `:362-365`) instead of
  `MISSING_TARGET_ID`.
- The `Dispatch override accepted` log line and the audit row's `target_id` (`postedTargetId`, `dispatch-intent.ts:229-232`, `:718`)
  carry the posted id unbounded.
- `extractIdAfter` keeps a sentence's trailing `.` in the id (`delete intent int-123.` extracts `int-123.`).
- `resolveIntent`'s gate (`intent-resolution.ts:4595-4610`) logs every throw from `buildConfirmationBody`, now including
  `TargetIdPathError`, as `Dispatch gate failed (DISPATCH_TOKEN_SECRET missing?)`. The outcome is fail-closed and the message names no
  id, but the text points an operator at the secret (cross-agent review CR-002; the file is #275's this round).
