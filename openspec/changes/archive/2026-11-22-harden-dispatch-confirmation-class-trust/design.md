## Context

See proposal.md for the problem and the reproduction. Current state, from the
tree this change is based on:

- The gate. `handleDispatchIntentToolInner` computes
  `needsConfirmation = !dryRun && resolveResult.operation.operationClass !== 'read'`
  (`src/tools/dispatch-intent.ts:277`). When true it either returns
  `needs_confirmation` (no token, `:291-318`) or verifies the token against the
  confirmation body (`:320-338`). The `operationClass` it echoes on that response
  is again the caller's (`:308`).
- The router. `dispatchOperation` looks the operation name up in the catalogue
  (`src/tools/operation-dispatcher.ts:112`) and routes on `meta.safetyClass`
  (`:129-142`); the execution step then keys the ETag flow on the catalogue's
  `ifMatch` flag (`dispatch-intent.ts:399`). Gating, routing and execution read the
  catalogue everywhere except line 277. The supplied label is still copied into
  three outcomes: the `needs_confirmation` echo (`dispatch-intent.ts:308`) and the
  dispatcher's `UNKNOWN_OPERATION` and `UNSUPPORTED_CLASS` results
  (`operation-dispatcher.ts:119`, `:148`), which `dispatch-intent.ts:362` forwards.
  None of the three decides anything.
- What the token covers. `buildConfirmationBody`
  (`operation-dispatcher.ts:38-60`) builds the body that is signed: method, path,
  the operation name, request body and target. The class is not part of it, so a
  token stays valid whatever label is attached to the request.
- Where labels come from. The regex classifier derives the class from the
  catalogue (`src/tools/operation-classifier.ts:144-153`). The AI path can supply
  its own (`validateAIResolvedResult` only checks that the field is a string,
  `intent-resolution.ts:493-497`); gating that on the resolve side is PR #161.
  Once a result is in the caller's hands, any field can be edited.
- Who calls. When authentication is configured, HTTP callers (REST and MCP)
  present one shared bearer token (`src/interfaces/mcp.ts:547-552`,
  `src/interfaces/bearer-auth.ts:29-37`); per-caller authorization is deferred to a
  future access-control layer (policy comment, `src/tools/intent-resolution.ts:3779-3781`).
  The catalogue is loaded once and cached (`src/tools/operation-catalogue.ts:84-92`)
  and is already read on the dispatch path (`dispatchOperation`, and
  `buildConfirmationBody` when a body is built), so one more lookup adds no I/O and
  no new dependency (`getOperationMeta` is already imported at
  `dispatch-intent.ts:22`).

### Threat model

The caller is whoever holds the service bearer token: in practice an MCP client
that is an AI agent, which can be steered by text it reads (a knowledge-base
document, a tool result), or a script on the REST API. Such a caller can already
post any `resolveResult` it likes and assert `dispatch.ready: true` itself. It can
also have the service execute a hand-built request in two calls through the
existing override bootstrap: with `override:true` and no token, a not-ready result
returns `needs_confirmation` plus a token signed over exactly the operation, target
and body that were posted (`dispatch-intent.ts:297-304`), and presenting that token
executes it (the existing unit test "VALID preview token, dryRun=false -> actually
executes" in `tests/unit/tools/dispatch-intent-override.test.ts` passes on the
current tree). It can also obtain a server-built token for an in-scope write that it
can phrase to `resolveIntent` (the 2026-07-11 policy dispatches every in-scope
operation). So this is not an escalation of what the caller may have the service
do.

What the label defeats is the structure of the confirmation: a token issued by the
server for the exact request, presented back before it runs. With the label
edited, the caller needs no server round trip at all: the server issues nothing,
verifies nothing, and the execution step accepts any non-empty string. That
matters because the token is what forces a deliberate step between an agent's
decision and a write, and an agent that has been steered should not be able to skip
that step with a one-field edit. The severity is a defence-in-depth and integrity
defect in the confirmation handshake: it turns two calls into one and removes the
server-issued token from the path. It is not an authorization bypass and, given the
override bootstrap above, it does not widen what an authenticated caller can get
executed.

## Goals / Non-Goals

**Goals:**
- The decision to require a verified token is a function of the operation named,
  through the same catalogue the dispatcher routes on, so the gate and the router
  cannot disagree.
- Fail closed for anything the catalogue cannot vouch for as `read`.
- No change for a result whose class already agrees with its operation, which is
  what the regex path produces.
- A small diff: one production file, a few lines.

**Non-Goals:**
- The AI-only gate (PR #161, `harden-ai-only-dispatch-gate`).
- The token format, secret handling, expiry or replay protection.
- Per-caller authorization.
- Tightening the input schema (an enum for `operationClass` or a cross-field
  refinement). The handler is deliberately permissive so malformed input yields a
  structured error rather than an SDK-level rejection (comment at
  `dispatch-intent.ts:45-62`), and a schema check would not cover the REST path:
  `handleToolExecution` calls the handler with the parsed body
  (`rest-api.ts:719`), and the registry uses the zod schema only to describe the
  tool (`rest-registry.ts:133-153`).
- Anything in `src/tools/operation-dispatcher.ts` or the catalogue.
- The adjacent finding below.

## Decisions

### D1. Derive the requirement from the catalogue class of the named operation

Read `getOperationMeta(resolveResult.operation.operation)?.safetyClass` once and
use it in place of the supplied class at line 277: only a catalogue `read` is
exempt, and `undefined` (uncatalogued) or any non-standard class is not.

Why: the gate and the router must read the same fact. The router already uses the
catalogue; the gate was the one decision that read the label.

Alternatives considered:
- Reject a mismatch only, keep line 277 as is. Equivalent safety for catalogued
  operations if the comparison is complete, but it leaves two sources of truth, adds
  an error path, and any later code that reads the label could reopen the hole.
- Sign the class into the confirmation body and verify it. Changes the token format
  (every outstanding token stops verifying) and does not help reads, which carry no
  token at all.
- Verify the token inside every write handler in `dispatchOperation`. Sound defence
  in depth, but the dispatcher today is pure routing and request building: it does
  not hold the secret or the confirmation body, and moving verification there is a
  larger change touching more code than this defect warrants. Reasonable later
  hardening.
- Leave as is. Rejected: the exploit is reproduced.

### D2. A mismatch is normalised, not rejected, and is logged

Once D1 holds, the label has no influence on gating, routing or execution, so
rejecting a mismatch adds no safety. It would add a failure mode for benign cases
that can occur: a stale label after a catalogue edit between resolve and dispatch,
an AI-supplied label that the resolve side has not corrected (the resolver's own
test fixtures contain such results, for example
`tests/unit/tools/intent-resolution-divergence-gate.test.ts:193`), a
stricter-than-needed label on a read. It would also turn a request that carries a
valid token into a failure. Instead `dispatchIntent` logs one structured warning
(operation, a bounded form of the supplied class, catalogue class, request id; never
a body or token, and never an unrecognised raw class value, see below)
when the operation is catalogued and its class differs, and the `operationClass`
echoed on a `needs_confirmation` response for a catalogued operation is the
catalogue's class (`:308`). No new status, no new error code.

As shipped (`handleDispatchIntentToolInner` in `dispatch-intent.ts`):
`catalogueClass` is `getOperationMeta(operation)?.safetyClass`, and when
`catalogueClass !== undefined && catalogueClass !== suppliedClass` the handler calls
`logger.warn` with the message
`Supplied operationClass differs from catalogue safety class; catalogue class governs`
and the fields object `{ requestId, operation, suppliedClass, catalogueClass }`, in
which `suppliedClass` is `suppliedClassForLog(suppliedClass)`, the bounded form
described under "Decision from code review" below, not the value the caller sent. The comparison is plain inequality on
the raw supplied value, so the warning fires once per dispatch for a catalogued
operation whose supplied class differs, and that includes a supplied class that is
missing (tasks 2.12 and 3.4 pin it). It sits after the input-validation,
`NO_OPERATION`, override and `DISPATCH_NOT_READY` returns, so a request rejected there
logs no mismatch warning, and before the dry-run decision, so a dry-run mismatch logs
once too. The unit tests pin the exact key set of the fields object (`requestId`,
`operation`, `suppliedClass`, `catalogueClass` and no other key), the values
(operation, the supplied class in its bounded form, catalogue class and a request id),
and that no token, secret or body fragment appears in the call; they do not pin the
message text. The class echoed on `needs_confirmation` is
`catalogueClass ?? suppliedClass`, the raw supplied value only when the operation is
not catalogued.

Decision from code review (CR-001, Medium, blocking): the warning records the
supplied class in a bounded form and never the raw value. The first version logged
`suppliedClass` as sent, but `operationClass` is a free string chosen by the caller,
and the REST route hands the posted body to the handler without the MCP Zod schema
(`rest-api.ts` only checks that the body is an object before calling the handler; the
registry uses the schema to describe the tool, see Non-Goals), so a secret, a token,
a very large or a multi-line string placed in that field would have reached the logs
as untrusted data. The logged value is now the supplied class itself when it is one of
`create`, `conditional`, `read`, `destructive` or `unknown` (the `OperationClass` union,
`operation-classifier.ts:87`), the fixed marker `invalid` for any other string or a
value that is not a string, and the fixed marker `absent` when none was supplied
(undefined or null). The helper is `suppliedClassForLog`, backed by an
`OPERATION_CLASSES: Record<OperationClass, true>` table next to the gate in
`dispatch-intent.ts`; keying the table by the type makes `tsc` fail if the union
changes without the table following it, and membership is tested against a `Set` of
the table's keys, so an inherited property name such as `constructor` and a
differently cased `READ` are `invalid` (both pinned by tests). A raw unrecognised
value is intentionally never logged: an operator who sees `invalid` learns that the
label was not a class, not what it contained. The other fields carry no caller free
text: `operation` is a catalogued name (the warning is only emitted when
`getOperationMeta` finds it, an exact map lookup), `catalogueClass` comes from the
catalogue file, and `requestId` is generated by the handler. The mismatch condition
and the echo are unchanged; the echo is a response to the same caller, not a log
entry. Alternative considered: truncate or escape the raw value. Rejected: any copy
of caller text in a log line keeps the disclosure and injection surface, and the
recognised classes are a closed set.

Not changed here, noted for a follow-up: two pre-existing log lines in the handler,
"Dispatch gate not ready" and "Confirmation token missing", record
`resolveResult.operation.operation` as supplied, which for an uncatalogued operation
is caller free text, and so does "Dispatch outcome (no execution)" when the
dispatcher refuses an uncatalogued operation, because the dispatcher's
`UNKNOWN_OPERATION` outcome carries the supplied name (`operation-dispatcher.ts:118`).
This change does not alter them; it is the same log-hygiene question as CR-001, out
of scope here.

The echoes this change does not touch keep the supplied label: the dispatcher's
`UNKNOWN_OPERATION` and `UNSUPPORTED_CLASS` outcomes (`operation-dispatcher.ts:119`,
`:148`, forwarded at `dispatch-intent.ts:362`), because changing them means editing
the dispatcher, which is out of scope and where the label governs nothing. A
`needs_confirmation` response for an uncatalogued operation has no catalogue class
to report, so it also keeps the supplied label (verified on the current code with a
write-class label: the response echoes it). That last case gets its own spec
scenario because its outcome is observable and unchanged for non-`read` labels; the
other two are existing dispatcher behaviour and stay unspecified here.

Alternative considered: reject with a controlled error such as
`OPERATION_CLASS_MISMATCH`. Its main advantage is that the rejection lands in the
dispatch audit row, which a log line does not. That is weighed in Open Questions; it
does not change the gate.

### D3. Uncatalogued and non-standard-class operations are not exempt, with no new early return

A catalogue miss makes the class `undefined`, which is not `read`, so the existing
confirmation path runs, exactly as it does today for an uncatalogued operation that
carries a write-class label. Verified on the current code: such a call yields
`needs_confirmation` or `INVALID_TOKEN` and sends no request; with a `read` label it
currently yields `UNKNOWN_OPERATION` instead, and will yield the same outcome as
the other labels after this change. No request is sent in any variant, because
`dispatchOperation` still refuses an uncatalogued operation. Alternative: return
`UNKNOWN_OPERATION` early for every uncatalogued operation. Tidier, but it changes
today's result for write-labelled unknown operations, which this change has no
reason to touch.

One consequence worth knowing: with `override:true`, a not-ready result and no token,
an uncatalogued operation now receives a bootstrap token whatever its label, signed
over a confirmation body that `dispatchOperation` will still refuse
(`UNKNOWN_OPERATION`, nothing sent). `buildConfirmationBody` falls back to a POST on
an empty path for a name the catalogue lacks (`operation-dispatcher.ts:49`, `:54`), the
token verifies against that body (`verifyConfirmation` in the handler), and routing then refuses
the operation. That is unchanged behaviour for any non-`read` label today (the unit
tests run the same round trip for `create` as a control) and is new only for the
`read` label. The spec makes no guarantee about issuing that token (its uncatalogued
scenario pins the status, the echoed class and that nothing is sent), so the
behaviour can change later without a spec change.

A catalogued operation can also carry a class that is not one of the four standard
ones: `parseCatalogue` casts `x-safety-class` unchecked and defaults a missing one to
`unknown` (`operation-catalogue.ts:61`), and the router has no handler for it
(`operation-dispatcher.ts:145-151`, `UNSUPPORTED_CLASS`). Verified on the current
code with a scratch catalogue whose `createIntent` has no `x-safety-class`, an
override result labelled `read` and an unsigned token: the result is
`error` / `UNSUPPORTED_CLASS`, `verifyConfirmation` is not called, and no request
is sent; the same input labelled `create` is `rejected` / `INVALID_TOKEN` after one
verification, and no request is sent. After this change the `read` label takes the
second path, because token verification (`:320-338`) runs before routing (`:342`).
The two invariants that matter hold before and after: the confirmation requirement
applies and no request is sent. A spec scenario pins the new outcome and a unit test
(see D5) fails on the current code.

### D4. Placement

Compute the catalogue class once, immediately before the existing line 277, and use
it for the gate, the mismatch log and the echoed class. The readiness check,
override validation and `buildConfirmationBody` stay as they are, so
`dryRun` and `override` behave identically.

### D5. Test approach

The repository requires an integration test written first for behaviour changes
(`AGENTS.md`, "Always Write Integration Tests"). The integration level can observe
one thing the unit level cannot: the real REST route and a real stub IC-MS. So a
deliberately small integration file, `tests/integration/tools/dispatch-class-trust.test.ts`
(owned by the tester role, written before the implementation), covers three cases
through `POST /api/v1/nlp/dispatches` with a hand-built resolve result (no AI and
no knowledge base are needed, like `dispatch-rest-envelope.test.ts`):

- a write labelled `read` with an unsigned token is `rejected` / `INVALID_TOKEN`
  and the stub IC-MS holds no intent with the test's unique name afterwards. The
  stub keeps created intents in memory and lists them on `GET /intent`
  (`tests/integration/infrastructure/stub-ic-ms-server.js`), and the test reads that
  list through the honest-read dispatch it also needs for case 3, so no extra
  access route is added. On the current code this case is expected to fail because
  the write executes and the name is in the list; the tester confirms that in the
  red run, which is also what shows the observation channel works;
- the same input with the honest class is rejected the same way (passes before and
  after);
- an honest read (`listIntents`) with no token is `dispatched`.

It does not cover the log line, the bootstrap round trip, or a catalogue entry with
a non-standard class: the log is not observable from the REST route, and the
catalogue is baked into the image, so those stay in the new unit test file
`tests/unit/tools/dispatch-intent-class-trust.test.ts`, which swaps the catalogue
through `INTENT_OPERATION_CATALOGUE` and `resetOperationCatalogue()`
(`operation-catalogue.ts:39`, `:95`), as `operation-catalogue.test.ts:144-145` does
with a fixture file. Both test files belong to the implementation PR.

## Risks / Trade-offs

- [A catalogue `read` operation with a write-class label no longer needs a token]
  → It has no side effects (the router builds a GET), the old behaviour followed
  from the label alone, and a spec scenario pins it.
- [A read-labelled write in a `dispatch.ready: true` result with no confirmation
  body and no token dead-ends at `needs_confirmation` without a token, because the
  bootstrap token is only issued when the result is not ready (`:298`)] → Unchanged:
  the same input returns the same response today, from the dispatcher's own
  presence check (verified on the current code). The change only affects what
  happens once a token is supplied (rejected instead of executed). Whether to offer
  a token there is an open question.
- [A catalogue edit changes an operation's class between resolve and dispatch] →
  The catalogue's class governs, so a stale `read` label can no longer skip
  verification; the client re-resolves. This is an improvement over today.
- [Uncatalogued operation labelled `read` changes from `UNKNOWN_OPERATION` to the
  confirmation outcome, and a non-standard-class operation labelled `read` changes
  from `UNSUPPORTED_CLASS` to `INVALID_TOKEN` for an unverified token] → Nothing
  executes in either before or after; tests pin the new outcomes and the absence of
  any request.
- [Log noise or leakage] → One line per mismatch on a catalogued operation; the
  regex path does not produce one, an AI-supplied class or an edited result can.
  The entry carries the catalogued operation name, the catalogue class, the request
  id and a bounded form of the supplied class (recognised class, `invalid` or
  `absent`), never the raw value, because that field is caller-controlled text
  (CR-001); tests assert it holds no token, body or raw unrecognised value.
- [Catalogue file missing or invalid] → Already fatal for every dispatch that
  reaches the router or builds a confirmation body (`dispatchOperation`,
  `buildConfirmationBody`) and caught by the handler's try/catch as
  `INTERNAL_ERROR`; this adds a lookup earlier in the same path, not a new failure
  mode.

## Migration Plan

No migration. No state, schema, token format or response shape changes (one echoed
value differs for a mismatched input), and tokens already issued stay valid because
the class is not in the signed body. It deploys as an ordinary release with no
sequencing against `resolveIntent`. Rollback is a revert of the commit, which
restores the label-trusting gate.

## Adjacent finding (out of scope, needs its own change)

Reproducing the label defect surfaced a related one. When the result carries
`dispatch.ready` and a `dispatch.confirmationBody`, the token is verified against
that `confirmationBody` as the caller echoes it (`dispatch-intent.ts:287-289`,
`:323`; the field is an opaque value in the schema, `intent-resolution.ts:233`).
Nothing compares that body with the operation, body and target that
`dispatchOperation` then executes (`:342-350`). In the same throwaway test, a token
signed for a create body was accepted on a request that named a destructive
operation. This needs a valid token for some write, which makes it narrower than the
label defect, but it is the same kind of defect: a valid token is bound to what the
caller says it covers rather than to what runs. It is not fixed here because the
remedy (rebuild the body from the operation being executed and verify that) decides
which bodies verify, and existing tests sign hand-built bodies of a different shape
from `buildConfirmationBody`'s (`tests/unit/tools/dispatch-intent-execution.test.ts:59`);
whether an echoed-then-parsed operation rebuilds byte-identically through the MCP
schema has not been checked. It deserves its own proposal (suggested name
`harden-dispatch-token-binding`), and this change's design deliberately leaves
`confirmationBody` handling untouched. Owner decision 2026-11-22: not pursued as a
separate change; this section is the record.

## Open Questions

- Should a class mismatch also be recorded in the dispatch audit row, not only in
  the log? It would need an audit-schema or `error_detail` convention change, so it
  can wait without altering this change's behaviour.
- Should the bootstrap token also be offered for a `dispatch.ready: true` result
  that carries no confirmation body, so the handshake does not dead-end? That
  changes an existing response for honest-but-malformed input, so it can wait.
