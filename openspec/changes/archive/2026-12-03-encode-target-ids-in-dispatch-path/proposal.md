## Why

Line numbers in this change are at `HEAD f6da3ba2` (`main` after #272), before this change's own edit.

GitHub issue #276 (found by the unit that fixed #271, PR #273) says that `fillPath` (`src/tools/operation-dispatcher.ts:73-75`)
puts a target id into the dispatch request path as written: `` `${basePath}${template}`.replace('{id}', id).replace('{draftId}', id) ``.
#273 closed one source of a bad id (an AI-written `target.*` is now dropped at ingress unless it matches
`^[A-Za-z0-9][A-Za-z0-9._-]*$`, at most 64 characters). This change fixes the builder, which every source goes through.

A probe through the real `handleDispatchIntentTool` with `fetch` stubbed (the method and URL `fetch` received, and the path
`new URL()` makes of a built path) on the unmodified code, with the caller's own posted `operation.target` (the one source that can
still carry any id), shows:

- **A real read goes where the id points, with the service bearer token and no confirmation token.** A `getIntent` result posted
  with `dispatch.ready: true` and `target.intentId: '../../admin/x?y=1'` sends `GET /intentManagement/admin/x?y=1` to IC-MS; `'..'`
  sends `GET /intentManagement/v5/` and `'.'` sends `GET /intentManagement/v5/intent/` (the list). The response body comes back
  to the caller. Reads need no token, and the readiness flag is the caller's own.
- **An id can name another resource than the one written.** `'a#b'` sends `GET .../intent/a`; `'int-1\n'` and `'int\t-1'` send
  `GET .../intent/int-1` (the URL parser drops tabs and newlines); `'int-\ud800'` (a lone surrogate) sends `.../int-%EF%BF%BD`.
- **`String.prototype.replace` reads `$` patterns in the id.** `` '$`' `` builds `/intentManagement/v5/intent//intentManagement/v5/intent/`;
  `'x{draftId}'` builds `/intent/xx{draftId}` (the second `replace` fills the id's own text).
- **A write is signed and previewed with the odd path, then refused late.** `override: true` on a not-ready result bootstraps a
  confirmation token over the caller's target, and the `needs_confirmation` preview and every dry run show the odd path. The real
  write is refused only because `executeConditionalRequest` (`src/clients/intent-management-client.ts:130-132`) cannot find an id
  matching `[a-zA-Z0-9-]+$` at the end of the path (it answers `400` itself, surfaced as `status: "rejected"`). Every write whose
  path takes an id goes through it (all have `x-if-match: true`), so no odd write path reached the wire; that guard is incidental
  and does not cover reads.

An honest id (`int-1234`) and a 70-character id the deterministic extractor writes dispatch unchanged; the full table is in
`design.md`.

## What Changes

- `fillPath` encodes the id with `encodeURIComponent` before it fills `{id}` or `{draftId}`, so any string id fills exactly one
  path segment. Every character an id from `resolveIntent` can carry today is unreserved, so `encodeURIComponent` leaves it as it
  is: the path, the signed confirmation body and the token for an honest id are byte-identical.
- An id that no encoding makes one segment naming one resource is refused with a controlled error instead of being built into a
  path: an id that is not a string (only a REST caller can post one), `.` and `..` (the URL parser resolves them as dot segments,
  and their `%2e` forms too), and a string with a lone surrogate (`encodeURIComponent` throws on it). Only when the operation's
  catalogue path takes the id; an empty id stays "no id", as today.
- `dispatchIntent` refuses such a result before it builds or verifies a confirmation body, with `status: "needs_renegotiation"`
  and `error.code: "INVALID_TARGET_ID"` (the dispatcher's vocabulary for a target problem, beside `MISSING_TARGET_ID`), a fixed
  message and one log line that carry no id, and no request. `dispatchOperation` returns the same outcome itself, and
  `buildConfirmationBody` throws rather than build such a path (`resolveIntent` already turns a throw there into "not
  dispatch-ready").
- A token signed before the deploy for an id that now encodes differently is refused (`CONFIRMATION_MISMATCH`, part `path`, or
  `INVALID_TOKEN` when the body is rebuilt), never sent to another path; `design.md` D4 walks it through.

Not changed: the REST paths and shapes, the MCP tool schemas, the token format and the signed text's shape, which operation is
dispatched, `targetIdOf`'s order, the empty-id behaviour, `src/tools/intent-resolution.ts`, `src/tools/operation-classifier.ts`
and the HTTP client.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: adds the requirement that a target id fills its request path as one encoded segment, and that an
  id which cannot is refused with `INVALID_TARGET_ID` before anything is signed, verified or sent.

## Impact

- `src/tools/operation-dispatcher.ts`: `fillPath`, a new exported `targetIdPathProblem`, `buildConfirmationBody`, and the
  conditional, read and destructive handlers.
- `src/tools/dispatch-intent.ts`: one check before the confirmation body is built.
- Tests: `tests/unit/tools/operation-dispatcher-path-encoding.test.ts` (builder level),
  `tests/unit/tools/dispatch-intent-target-id-path.test.ts` (handler level, `fetch` stubbed) and
  `tests/integration/tools/dispatch-target-id-path.test.ts` (REST, stub IC-MS; registered in `BATCH_INFRA` and the CI job
  `base-group-2`). One existing expectation changes: `dispatch-intent-override-audit.test.ts` pinned the raw built path of a posted
  id with a NUL byte; it is now the encoded path.
- Docs: `docs/nlp-natural-language-guide.md` (the dispatch section), `docs/analysis/intent-resolution-pipeline.md`,
  `docs/integration-test-coverage.md` and `tests/integration/README.md` (the new integration file).
- `changelog.d/encode-target-ids-in-dispatch-path.bugfix.md`.
- Refs #273; GitHub issue #276.
