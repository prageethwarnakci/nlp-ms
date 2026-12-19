## Context

Line numbers are at `HEAD 6739867b`, before this change's edit. The id sources (S1 the deterministic extractor, S2 the AI answer,
S3 the caller's posted target, S4 the override bootstrap, S5 the posted confirmation body) are the ones
`openspec/changes/encode-target-ids-in-dispatch-path/design.md` maps. Engram `architecture/dispatch-target-id-path-segment` (#920)
holds the rule this change builds on: `fillPath` encodes the id into one segment and refuses what encoding cannot fix.

**How a write reaches IC-MS or ID-MS.** Every catalogue operation whose path takes an id and that writes has `x-if-match: true`
(`authorSpecDraft`, `deleteDraft`, `deleteIntent`, `replaceDraft`, `replaceIntent`, `retireSpecification`, `submitExistingDraft`).
`dispatchIntent` sends them through `executeConditionalRequest` (`src/tools/dispatch-intent.ts:643-645`). That happens after the
token was verified (`:542-560`), the rebuilt body compared (`:565`) and the built request checked against the signed one (`:616-621`).
`executeConditionalRequest` (`src/clients/intent-management-client.ts:125-171`) first matches the path against
`/\/(intent|intentSpecification)\/(?:draft\/)?([a-zA-Z0-9-]+)$/` (`:130`) and answers `{ status: 400 }` itself when the match fails
(`:131-133`). `interpretResponse` turns that into `rejected` (`:100-105`). The match group is never used: the GET path is the request
path (`:136`, a no-op `replace`). So the regex is only a guard, and it is narrower than what `fillPath` writes:

| Id | Source | Segment `fillPath` writes | Old guard |
|---|---|---|---|
| `int-1234`, UUID | S1, S2 | same | accepts |
| `draft_77`, `ispec.v1` | S1 (`[\w.-]`, `operation-classifier.ts:188`), S2 (`[A-Za-z0-9._-]`) | same | **refuses** |
| `a/b`, `ü-1`, `a%2Fb`, ... | S3, S4 | `a%2Fb`, `%C3%BC-1`, `a%252Fb` | **refuses** |

**What a read sends.** A read is never signed: the catalogue class decides `needsConfirmation` (`dispatch-intent.ts:469`), and
`resolveIntent` marks a read ready with no token (`intent-resolution.ts:4582-4587`). `dispatchRead`
(`operation-dispatcher.ts:426-453`) starts from the raw template and fills it only when `targetIdOf` finds an id (`:440-443`). So:

- with no id, `GET /intentManagement/v5/intent/{id}` is built and sent (`fetch` writes it as `%7Bid%7D`);
- for `getIntentReport` and `listIntentReports` (`catalogue/intent-operations.openapi.yaml:153-190`, in scope, `x-requires-target:
  true`), `{intentId}` is never filled, because `fillPath` fills `{id}` and `{draftId}` only (`operation-dispatcher.ts:139`).

`resolveIntent` never produces either shape as ready. An in-scope read that needs a target and has none is withheld with
`TARGET_ID_REQUIRED` (`intent-resolution.ts:4538-4551`). No classifier names a report operation (`operation-classifier.ts:67-76`).
Only a hand-posted result (S3) reaches them: over MCP with any `target` the schema allows (`intent-resolution.ts:285-289`), over
REST with any shape (`src/interfaces/rest-api.ts:389`).

**Where the posted id is recorded.** `postedTargetId` (`dispatch-intent.ts:230-233`) returns the posted id as it is (a non-empty
string, else null). It is the `targetId` of the `Dispatch override accepted` entry (`:385`) and the row's `target_id` (`:744`). The
column is `TEXT` (`migrations/003_add_dispatch_override_audit.sql:14`). The repository replaces a NUL and nothing else
(`toTextParam`, `src/db/audit-repository.ts:46-58`). The same log entry already bounds the posted operation name to 128 characters
(`operationForOverrideLog`, `dispatch-intent.ts:259-269`).

**The two log entries.** `resolveIntent`'s gate builds and signs the body in one `try` (`intent-resolution.ts:4588-4606`), and its
`catch` logs `Dispatch gate failed (DISPATCH_TOKEN_SECRET missing?)`. `getConfirmationSecret` throws a plain `Error` naming the
variable (`src/tools/confirmation-tokens.ts:67-72`). `buildConfirmationBody` can throw `TargetIdPathError`
(`operation-dispatcher.ts:88-93`, `:138`). The bootstrap `catch` (`dispatch-intent.ts:518-522`) wraps `signConfirmation` and
`getConfirmationSecret` only.

## Goals / Non-Goals

**Goals**
- No write is refused for its id after the token was issued: the HTTP client accepts every segment `fillPath` writes, and a write
  with no id is refused before the bootstrap signs (D3b).
- No request is sent with an unfilled catalogue placeholder. A refusal is a controlled result, given before any token is issued
  or any request is sent.
- The posted target id that reaches a log entry or the audit row is bounded, and is a prefix of what was posted.
- An id the extractor takes from a sentence does not end in the sentence's full stop.
- Neither log entry names a cause it does not know.

**Non-Goals**
- No MCP schema, REST path, token format or audit-table schema change. No change to the paths, bodies and tokens of honest ids.
- Not dispatching the report reads. Filling `{intentId}` needs a second id, and the MCP target has no slot for it (Open Questions).
- Not bounding `request_path` or the `Executing dispatch request` entry's `path` (Follow-ups).
- Not the AI shape check's acceptance of a trailing `.` (`TARGET_ID_SHAPE`, `operation-classifier.ts:538`): it is #273's ingress rule for
  AI text, and issue #284 names only the extractor (Follow-ups).
- No edit to `intent-resolution.ts` outside the gate's `catch` (#277 and #240 own other regions this round).

## Decisions

### D1. The client accepts exactly the segment `fillPath` writes, decided by one predicate

`isTargetIdPathSegment(segment)` is exported from `src/tools/operation-dispatcher.ts`, beside `pathSegmentOf`. It returns true only
when `decodeURIComponent(segment)` succeeds and `pathSegmentOf(decoded)` gives back `segment`. `pathSegmentOf` is the function
`fillPath` encodes with, and it refuses `.`, `..`, non-strings and unpaired surrogates. `executeConditionalRequest` matches
`/\/(?:intent|intentSpecification)\/(?:draft\/)?([^/]+)$/` and refuses (the same `400`, before any request) when the predicate is
false.

So the client accepts a segment exactly when some id `fillPath` would fill gives that segment. A `%2E`, an unneeded `%61`, a
lower-case `%2f`, a malformed `%C3`, a raw `?`, `#`, space or non-ASCII character, and an empty segment are all refused. An id
that passes `targetIdPathProblem` (the check `dispatchIntent` runs before it builds the body, `dispatch-intent.ts:477`) therefore
always passes the client. The test file pins this for every `If-Match` operation and eight ids: the token round trip ends with the
ETag GET and the write to the same encoded path.

Alternatives:
- (a) A wider regex for one encoded segment (`([A-Za-z0-9._~!*'()-]|%[0-9A-F]{2})+`). It would accept `%2E%2E` (a dot segment to
  the URL parser), `%61` and invalid UTF-8 like `%C3`, so it would need its own dot-segment rule. That is a second statement of a
  rule `pathSegmentOf` already owns, and the two can drift.
- (b) Keep the regex and refuse earlier, in `dispatchIntent`, any id it would refuse. The late refusal goes away, but `draft_77`
  and `ispec.v1` stay refused. They are honest ids S1 and S2 write, and `resolveIntent` signs tokens for them.
- (c) Drop the guard. The client is a module boundary that any caller can reach, and the guard is cheap. It also keeps a dot
  segment from reaching the wire if a future path builder bypasses `fillPath`.

The match group is still not used for the request: the GET goes to `request.path` as before, and the no-op `replace` is removed.
The message `Could not extract resource ID from path` is kept.

### D2. A path with a placeholder no target id fills: `UNSUPPORTED_OPERATION`, before routing

`dispatchOperation` checks the catalogue template against `/\{(?!(?:id|draftId)\})[^{}]+\}/` after the existing
`INVALID_TARGET_ID` check (`operation-dispatcher.ts:274-283`) and before it routes by class. A match returns `status: "error"`,
`reason` and `error.code` `"UNSUPPORTED_OPERATION"`, a fixed message (`UNSUPPORTED_OPERATION_MESSAGE`), and no request, for every
target and mode. `dispatchIntent` passes the outcome through, like any other result that is not `dispatched`
(`dispatch-intent.ts:588-603`), and the audit row records it.

Why here: it is the one place every route goes through: a real read, a dry run, an override. A read is never signed, so no token is
issued first. The two operations that match are reads. A unit test requires that every catalogue operation with such a
placeholder be a read. If a write with one is added, `dispatchIntent` would sign it before this refusal, and that test fails first.

Why a new code and not an existing one:
- `MISSING_TARGET_ID` (`needs_renegotiation`) tells the caller to name the resource. The caller of `listIntentReports` did, and no
  target shape can carry a second id over MCP (the schema has `intentId`, `draftId` and `specId`, and strips `id`), so
  renegotiation cannot succeed.
- `DISPATCH_NOT_READY` is about the posted readiness. The override and the dry run bypass it, and its remedy is `override: true`,
  which would not help here.
- `UNKNOWN_OPERATION` says the operation is not catalogued, and it is. `UNSUPPORTED_CLASS` says the safety class is not handled,
  and the class is `read`.

`status: "error"` matches the dispatcher's other refusals about what it cannot do (`UNKNOWN_OPERATION`, `UNSUPPORTED_CLASS`,
`operation-dispatcher.ts:262-270`, `:305-311`). `error.code` is a free string in the output schema (`dispatch-intent.ts:166-169`),
and the status enum is unchanged, so no schema changes.

The order with `INVALID_TARGET_ID`: `dispatchIntent` checks the target id first (`:477`), so a report read with `..` gets
`INVALID_TARGET_ID` at both layers. `dispatchOperation` keeps the same order, so the two layers agree.

### D3. A read whose path takes an id, posted with none: `MISSING_TARGET_ID`

`dispatchRead` returns `needs_renegotiation` / `MISSING_TARGET_ID` with no request when the template has `{id}` or `{draftId}` and
`targetIdOf` finds no id. That is the writes' own shape (`:376-384`, `:469-477`). "No id" is `targetIdOf`'s rule: an empty or falsy
value under every key. It is the same rule the empty-id requirement of #281 keeps for writes. A read whose path takes no id
(`listIntents`, `listSpecifications`) is unchanged. The check is an insertion at the top of `dispatchRead`. The path-building lines
and the return stay as they are, because #285 edits the dry-run status there this round.

### D3b. A write posted with no id is refused before the bootstrap signs (cross-agent review CR-001)

`dispatchIntent` signed a token over the empty id segment for a not-ready id-less write posted with `override: true` (the
bootstrap, `dispatch-intent.ts:517-523`), and the confirmed call was then refused by the handler with `MISSING_TARGET_ID`
(`operation-dispatcher.ts:376-384`, `:469-477`). That is item 1's pattern: a refusal after the token. #281's probe recorded it
(`''`: "issued over `.../intent/`; `MISSING_TARGET_ID`"). `dispatchIntent` now asks `targetIdMissing(operation, target)`, beside
`targetIdPathProblem` and after it (an id that is present but cannot be a segment is `INVALID_TARGET_ID`). It returns
`needs_renegotiation` / `MISSING_TARGET_ID` with `MISSING_TARGET_ID_MESSAGE` before it builds the confirmation body, for every
class. A ready id-less write posted without a token gets this refusal instead of a preview of `.../intent/`. The outcome code is
the one the handler gave on the next call, so only its timing and message change. `resolveIntent` never makes such a result
ready (`TARGET_ID_REQUIRED`, `TARGET_DRAFT_REQUIRED`, `intent-resolution.ts:4509-4551`). The override and readiness checks still
come first. `buildConfirmationBody` still signs an empty segment for a target with no id, so the existing requirement about the
empty segment holds; `dispatchIntent` just no longer calls it for such a target.

### D4. The posted id is cut to 128 characters, through `boundAiText`'s identifier mode

`postedTargetId` returns `boundAiText(id, MAX_POSTED_TARGET_ID_LENGTH, { normalize: false })`, with `MAX_POSTED_TARGET_ID_LENGTH =
128`, for a non-empty string, and null as before otherwise. One function, so the log entry and the row still cannot disagree.

- **The helper:** `boundAiText` (`src/core/safe-error-text.ts:169-178`), the one bounding helper #239/#250 introduced. Its
  identifier mode (`normalize: false`) only cuts. The message mode (`safeErrorText`) collapses whitespace, trims and redacts
  credential shapes, which would record an id the caller did not post. `' int-1\n'` would become `int-1`, which names another
  resource: the confusion #276 removed from the path. With the identifier mode, the recorded value is always a prefix of what was
  posted. The NUL handling stays in the repository (`audit-repository.ts:46-58`).
- **The bound:** 128 is the bound the same log entry already gives the posted operation name (`dispatch-intent.ts:259`). It is twice
  #273's AI-id bound (64), so every id S2 can write and every UUID is recorded whole. `MAX_AI_IDENTIFIER_LENGTH` (64) is not reused:
  its doc ties it to forging a service reason, and it would cut deterministic ids of 65 to 128 characters that dispatch today.
- **No schema change:** the column stays `TEXT`. A cut id carries no marker, so a 128-character value may be a cut one. Adding a
  marker would make the row hold text that is not a prefix of the id.

### D5. `extractIdAfter` drops a trailing full stop

The token pattern changes from `([a-z0-9][\w.-]{2,})` to `([a-z0-9][\w.-]+[\w-])`: at least three characters, the last one not `.`.
Backtracking leaves every trailing `.` outside the match (`int-123.` and `int-123...` give `int-123`). Every `.` inside is kept
(`ispec.v1`, `int-1.2.3`), and a trailing `-` or `_` is kept, because only `.` is sentence punctuation here. The three-character
minimum now applies to the id without the full stop, so `delete intent a1.` extracts no id, where it used to extract `a1.`. That
gives the same renegotiation as `delete intent a1`.

Alternatives: strip after the match (`tok.replace(/\.+$/, '')`) and check the length again, which has the same effect in two
steps; or strip one `.` only, which leaves `int-123..` for an ellipsis.

Effect on the AI corroboration (#844, which compares an AI id with the extracted id): for "cancel intent int-123.", an AI id
`int-123` now equals the extracted id and an AI id `int-123.` no longer does. A token `resolveIntent` issued before the deploy for
`int-123.` still verifies and dispatches to `/intent/int-123.` (#281 D4: the posted body is not re-extracted).

### D6. The two log entries say what failed, and carry the error's class

- Gate (`intent-resolution.ts:4603`): `Dispatch gate failed: the confirmation body could not be built or signed`, with
  `{ errorClass, error, requestId }`.
- Bootstrap (`dispatch-intent.ts:521`): `Could not bootstrap confirmation token`, with `{ errorClass, error, requestId }`.

`errorClass` is the thrown value's `name` (`Error`, `TargetIdPathError`), or its `typeof` when it is not an `Error`. `error` is the
existing message. For the missing secret it names `DISPATCH_TOKEN_SECRET`. For a refused id it names the problem class
(`dot_segment`, ...) and never the id (#281 pins `TargetIdPathError`'s message). The operator reads the cause from the entry, not
from a guess in its text. The new field is one key on a warn entry, and no test or consumer reads these two entries' keys.

## Risks / Trade-offs

- [The client now sends a write whose id the old regex refused, such as `draft_77` or `a%2Fb`, and IC-MS or ID-MS decodes `%2F` before
  it routes] → The path is the one the token signed and the preview showed (`differingRequestParts` still requires it). The
  encoded-slash risk is #281's known limitation, which reads already had; writes now share it. No id `resolveIntent` writes needs
  encoding.
- [A hand-posted report read that used to get a 404 or 400 from IC-MS now gets `UNSUPPORTED_OPERATION` from nlp-ms] → It never
  reached a report: the path carried `{intentId}`. The new answer says why and sends nothing.
- [A hand-posted id-less `getIntent` that used to "succeed" against a server that maps `%7Bid%7D` to something now gets
  `MISSING_TARGET_ID`] → It named no resource. `resolveIntent` never produced it (`TARGET_ID_REQUIRED`).
- [An audit reader matches `target_id` on a full id longer than 128 characters] → Only S1 or S3 can write one. The row keeps its
  first 128 characters, and `request_path` still has the full (encoded) id when a request was built. Documented.
- [`delete intent a1.` no longer extracts `a1.`] → It now renegotiates for the id, like `delete intent a1`. Two-character ids were
  never extracted.
- [Merge conflict with #285 (`dispatchRead`'s dry-run status) and #277/#240 (`intent-resolution.ts`)] → This change inserts lines at
  the top of `dispatchRead` and leaves its path-building and return lines alone. In `intent-resolution.ts` it changes one log
  statement.

## Migration Plan

No migration: no schema, REST path, environment variable or database change. Rows written before the deploy keep their unbounded
`target_id`. Rollback is reverting the change. Writes with `_`, `.` or encoded ids are then refused by the client again after the
token, and the report and id-less reads are sent with their placeholders again. No data depends on the change.

## Open Questions

- Should nlp-ms dispatch the report reads? `listIntentReports` could fill `{intentId}` from `target.intentId`. `getIntentReport`
  needs a second id that the MCP target schema has no field for (`intent-resolution.ts:285-289`; `id` is stripped). Adding one is an
  MCP schema change, so it is the owner's decision. This change refuses both until then.
- Should `request_path` and the `Executing dispatch request` entry's `path` be bounded too? See Follow-ups.

## Follow-ups (found, not fixed here)

- The audit row's `request_path` (`builtRequestPath`, `dispatch-intent.ts:690-693`) and the `Executing dispatch request` entry's
  `path` (`:623-628`) carry the built path unbounded. For a preview of a result posted `ready: true` it is the caller's own
  `confirmationBody.path`, of any length. Bounding it trades away the column's promise that it is exactly what was sent, so it
  needs its own decision.
- The AI shape check keeps an AI-written id with a trailing `.` (`TARGET_ID_SHAPE`, `operation-classifier.ts:538`).
