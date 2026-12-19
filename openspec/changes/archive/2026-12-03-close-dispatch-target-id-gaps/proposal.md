## Why

Line numbers in this change are at `HEAD 6739867b` (`main` after #281), before this change's own edit.

GitHub issue #284 lists five gaps in how `dispatchIntent` handles a target id. The unit that fixed #276 (PR #281) found them, and
none was in that change's scope. Each one is reproduced by a unit test that fails on the unmodified code (counts in `tasks.md`):

1. **An honest id is refused after the token was issued.** `executeConditionalRequest`
   (`src/clients/intent-management-client.ts:125-136`), which sends every write that takes `If-Match`, takes the id from the end
   of the path with `/\/(intent|intentSpecification)\/(?:draft\/)?([a-zA-Z0-9-]+)$/` (`:130`) and answers `400` itself when it does
   not match (`:131-133`). The deterministic extractor writes ids with `_` and `.` (`draft_77`, `ispec.v1`;
   `src/tools/operation-classifier.ts:188` allows `[\w.-]`), and since #281 every id that needed encoding is percent-encoded in the
   path. None of them matches. The caller sees `rejected` with `Client error: 400` only on the second call, after a confirmation
   token was issued and the preview was shown. Reproduced for all seven `If-Match` operations.
2. **A report read is sent with a literal `{intentId}`.** `getIntentReport` (`GET /intent/{intentId}/intentReport/{id}`) and
   `listIntentReports` (`GET /intent/{intentId}/intentReport`) are in scope in the catalogue
   (`catalogue/intent-operations.openapi.yaml:153-190`). `fillPath` (`src/tools/operation-dispatcher.ts:134-140`) fills only `{id}`
   and `{draftId}`, so the request carries `{intentId}` (sent as `%7BintentId%7D`).
3. **A read posted with no id is sent as `GET .../{id}`.** `dispatchRead` (`src/tools/operation-dispatcher.ts:440-443`) fills the
   path only when there is an id, and otherwise sends the template as it is. A conditional or destructive write with no id gets
   `MISSING_TARGET_ID` (`:376-384`, `:469-477`).
4. **The posted id is logged and stored unbounded.** `postedTargetId` (`src/tools/dispatch-intent.ts:230-233`) feeds both the
   `Dispatch override accepted` log entry (`:381-390`) and the audit row's `target_id` (`:744`), with no length limit. A
   10 000-character id is recorded whole.
5. **The extractor keeps a sentence's full stop.** `extractIdAfter` (`src/tools/operation-classifier.ts:187-197`) reads
   "cancel intent int-123." as the id `int-123.`, so the later request names a resource that does not exist.

Also, two log entries name a cause they do not know. `resolveIntent`'s gate logs every throw from building or signing the
confirmation body as `Dispatch gate failed (DISPATCH_TOKEN_SECRET missing?)` (`src/tools/intent-resolution.ts:4603`). Since
#281 that includes a refused target id (`TargetIdPathError`). The override bootstrap logs `Could not bootstrap confirmation token
(DISPATCH_TOKEN_SECRET missing?)` (`src/tools/dispatch-intent.ts:521`) for any error in its `try`.

## What Changes

- `executeConditionalRequest` accepts exactly the last path segment that `fillPath` writes for an id: the segment must decode,
  and encoding the decoded id again must give back the same segment, which must not be `.` or `..`. The rule lives once, in
  `src/tools/operation-dispatcher.ts` (`isTargetIdPathSegment`, beside `pathSegmentOf`), and the client calls it. No id that
  `dispatchIntent` lets through can be refused by the client any more, so nothing is refused after the token was issued.
- `dispatchOperation` refuses an operation whose catalogue path has a placeholder other than `{id}` or `{draftId}` (the two report
  reads) with `status: "error"` and `error.code: "UNSUPPORTED_OPERATION"`, before it routes. It sends no request. A read is never
  signed, so no token is issued. A unit test requires every such catalogue operation to be a read.
- `dispatchRead` refuses a read whose path takes `{id}` or `{draftId}` when the target names no id, with the writes' own
  `needs_renegotiation` / `MISSING_TARGET_ID`, and sends no request.
- `dispatchIntent` refuses a write whose path takes an id, posted with none, with `MISSING_TARGET_ID` before it builds the
  confirmation body. The override bootstrap used to sign a token over the empty id segment, and the confirmed call was then
  refused (cross-agent review CR-001).
- `postedTargetId` cuts the posted id to 128 characters with `boundAiText(id, 128, { normalize: false })`, the identifier mode
  #250 added, which only cuts and never trims, collapses or redacts. The log entry and the audit row read the same value. No
  schema change: `target_id` is `TEXT` (`migrations/003_add_dispatch_override_audit.sql:14`).
- `extractIdAfter` drops a sentence's trailing `.` from the id and keeps every `.` inside it. The three-character minimum applies
  to the id without the full stop.
- Both log entries say what failed, not why: `Dispatch gate failed: the confirmation body could not be built or signed` and
  `Could not bootstrap confirmation token`. Each carries a new `errorClass` field (the thrown error's `name`, such as `Error` or
  `TargetIdPathError`) beside the existing `error` message. That message says what was wrong: it names the missing variable, or the
  path problem class with no id.

Not changed: every MCP tool schema and REST path; the token format; the paths, signed bodies and tokens for honest ids (#281's
byte-identical guarantee); the audit table's schema; `targetIdOf`; the empty-id rule; the order of the existing refusals in
`dispatchIntent`.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: adds four requirements. A write that passes the target-id check is sent after its token and
  never refused by the HTTP client's own id check. A dispatched path never carries an unfilled placeholder. The posted target id
  is bounded where it is logged and stored. A sentence's full stop is not part of an extracted id. The neutral gate log entries
  are scenarios of the first requirement.

## Impact

- `src/clients/intent-management-client.ts`: `executeConditionalRequest`'s id check.
- `src/tools/operation-dispatcher.ts`: `isTargetIdPathSegment`, `UNSUPPORTED_OPERATION_MESSAGE`, the placeholder check in
  `dispatchOperation`, and the id check in `dispatchRead`.
- `src/tools/dispatch-intent.ts`: `postedTargetId`'s bound and the bootstrap log entry.
- `src/tools/operation-classifier.ts`: `extractIdAfter`'s token pattern.
- `src/tools/intent-resolution.ts`: the one log entry in the gate's `catch`. Nothing else in the file changes.
- Tests: `tests/unit/clients/intent-management-client.test.ts`, `tests/unit/tools/operation-dispatcher-path-encoding.test.ts`,
  `tests/unit/tools/dispatch-intent-target-id-gaps.test.ts` (new), `tests/unit/tools/dispatch-intent-override-audit.test.ts`,
  `tests/unit/tools/operation-classifier.test.ts`, `tests/unit/tools/intent-resolution-dispatch-gate-log.test.ts` (new). The
  dispatch harness gains the `postedResult` / `dispatchResult` / `sentRequests` helpers, and
  `dispatch-intent-target-id-path.test.ts` uses them instead of its own copies.
- Docs: `docs/nlp-natural-language-guide.md` (the target-id paragraph and the audit paragraph). Changelog fragment
  `changelog.d/close-dispatch-target-id-gaps.bugfix.md`.
- No migration, no environment variable, no dependency.
