## Context

Line numbers are at `main` `ea4953af`, before this change's edit. The rules this change builds on are in
`openspec/changes/encode-target-ids-in-dispatch-path/design.md` (#276/#281: `fillPath` encodes the id into one segment) and
`openspec/changes/close-dispatch-target-id-gaps/design.md` (#284/#292: the 128-character id bound, the extractor's full stop,
`isTargetIdPathSegment`, `MISSING_TARGET_ID` before signing). Engram: `architecture/dispatch-target-id-path-segment` (#920),
`architecture/dispatch-target-id-gaps` (#937), `architecture/ai-operation-object-shape-check` (#915).

**Where the path is recorded.** `builtRequestPath` (`src/tools/dispatch-intent.ts:717-720`) returns `result.request.path` when it
is a string and null otherwise. It is the audit row's `request_path` (`:776`). The `Executing dispatch request` entry logs
`dispatchOutcome.request.path` (`:650-655`). Neither has a bound. The posted id beside them does: `postedTargetId` cuts it with
`boundAiText(id, 128, { normalize: false })` (`:229-242`). `boundAiText`'s identifier mode returns a string of at most `max`
characters unchanged and cuts a longer one to exactly `max`, with no marker (`src/core/safe-error-text.ts:169-178`). The column is
`TEXT`. The path is `DEFAULT_BASE_PATH` (`/intentManagement/v5`, `src/tools/operation-dispatcher.ts:61`) plus the catalogue
template, with the id encoded by `encodeURIComponent` (`fillPath`). The longest template is `/intentSpecification/draft/{draftId}`
(`catalogue/intent-operations.openapi.yaml:261`), so the longest path without its id is 47 characters. For a preview of a result
posted `dispatch.ready: true`, the path is the caller's own `confirmationBody.path` (`dispatch-intent.ts:525-527`), of any length.

**The AI id shape.** `checkTarget` (`src/tools/operation-classifier.ts:573-589`) keeps a value under `id`, `intentId`, `draftId` or
`specId` (`TARGET_ID_KEYS`, `:534`) only if `isWellShapedTargetId` holds (`:564-566`): a string of at most 64 characters matching
`TARGET_ID_SHAPE` (`:541`). A malformed id is removed, never cut (#273 D6). The extractor's pattern since #284 is
`[a-z0-9][\w.-]+[\w-]` (`:191`): the last character is not `.`.

**Can `target.id` reach the M4 gate?** Yes:

- The prompt shows only `draftId` (`prompts/intent-resolution.md:132`, `:146`), but nothing stops an AI writing `id`.
- `checkAiOperationObject` keeps `id` (`TARGET_ID_KEYS`, `operation-classifier.ts:533-534`: "targetIdOf reads `id` first"). It runs
  on every AI operation object (`intent-resolution.ts:664`). `normalizeAIOperation`'s `cleanTarget` (`operation-classifier.ts:365-373`),
  which drops `id`, serves the separate classifier module, not resolveIntent.
- The merge keeps the AI's object in four branches: AI-only (`intent-resolution.ts:2252-2275`), a divergence (`:2406-2421`), both
  failed (`:2187-2250`), and the domain-ambiguity branches when the AI is the side they keep (the deterministic operation is used
  only when that side has none, `:2064-2066`, `:2140-2142`). When
  both paths resolve operations that match, or reads/deletes of the same class, the deterministic object replaces the AI's
  (`:2383-2393`), so `id` does not survive.

The new test file pins this at handler level: an AI `getIntent` or `deleteIntent` with `target: { id: "int-777" }` comes back with
that target in the AI-only and the divergence branches, and without it when both paths resolve the same read.

**Is any such result dispatch-ready?** No, with or without the M4 gate. In each branch that keeps the AI's object, another gate
holds it:

- AI-only: `applyAiOnlyProvenanceWarning` (`:2543-2570`) holds every AI-only result whose ids the deterministic classification did
  not extract under the same key (`aiOnlyResultIsCorroborated`, `:2501-2519`, over `OPERATION_TARGET_ID_FIELDS`, which includes
  `id`, `:2478`). The classifier never writes `id`, so the hold always applies. `AI_ONLY_UNCORROBORATED` gates dispatch
  (`:1344-1352`).
- Divergence: `OPERATION_DIVERGENCE` gates dispatch (`:1345`).
- Both failed: not `resolved`. Ambiguity: `ambiguous`. `evaluateDispatchGate` (`:4337`) withholds both.

So the M4 branch only decided which answer such a caller got: `TARGET_ID_REQUIRED` ("please provide the id") instead of the hold
that the same id under `intentId` gets.

**What an MCP caller can post back.** `dispatchIntent`'s MCP input schema is `z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA).partial()
.passthrough()` (`dispatch-intent.ts:81-84`). `.passthrough()` applies to the top level only. The nested `operation.target` is
`z.object({ intentId, draftId, specId })` (`intent-resolution.ts:285-289`), which strips unknown keys, and the MCP SDK hands the
handler the parsed value (`@modelcontextprotocol/sdk` 1.32.2, `dist/cjs/server/mcp.js`, `validateToolInput` returns
`parseResult.data`). The output is only validated, not replaced, so the caller does receive `target.id`. The REST route applies no
schema (`src/interfaces/rest-api.ts:389`), so a REST caller posts it back intact.

## Goals / Non-Goals

**Goals**
- The request path in the audit row and the `Executing dispatch request` entry is bounded, is a prefix of the built path, and is
  whole for every path whose id `target_id` records whole.
- The AI shape check keeps exactly the ids the extractor's rule allows at the end of an id: never a trailing `.`.
- A result that names its id under `id` is not told it names none.

**Non-Goals**
- No MCP schema, REST path, audit-table schema or token change. The request that is sent and the `request` returned to the caller
  are not cut.
- No change to which keys the shape check keeps, and no remapping of an AI `id` to another key (Open Questions).
- No change to the `TARGET_DRAFT_REQUIRED` branch (`intent-resolution.ts:4527-4537`) or to the `guidance` assignments of the M4
  block (#294 changes those this round).
- No change to `targetIdOf` or `postedTargetId`.

## Decisions

### D1. The recorded path is cut to 1280 characters, through `boundAiText`'s identifier mode

`recordedRequestPath(path)` returns `boundAiText(path, MAX_RECORDED_REQUEST_PATH_LENGTH, { normalize: false })` for a string and
null otherwise. `builtRequestPath` returns `recordedRequestPath(result.request?.path)`, and the `Executing dispatch request` entry
logs `recordedRequestPath(dispatchOutcome.request.path)`. One helper, so the row and the entry cannot disagree.

- **The bound:** `MAX_RECORDED_REQUEST_PATH_LENGTH = 10 * MAX_POSTED_TARGET_ID_LENGTH`, 1280. It keeps whole every path whose id is
  at most 128 characters, the ids `target_id` records whole, however the id encodes: 47 characters of path plus at most 9 per id
  character (a three-byte UTF-8 character, `€` to `%E2%82%AC`) is 47 + 9 × 128 = 1199. Every id resolveIntent writes needs no
  encoding and has at most 64 characters, so its path has at most 111. A test fills every catalogue path that takes an id with
  `€` × 128 and requires the row to hold it whole.
- **The helper:** the identifier mode only cuts. The message mode would trim, collapse whitespace and redact, and record a path that
  was not built. This is #284 D4's reasoning for the id.
- **No marker:** a cut path carries none, as a cut id carries none, so the record is always a prefix of the built path. A path
  longer than 1280 characters means an id longer than 128 (whose `target_id` is cut too), or a caller-posted preview path.

Alternatives:
- (a) 512, enough for a 128-character ASCII id with every character percent-encoded (47 + 384). A 128-character non-ASCII id would
  then be whole in `target_id` and cut in `request_path`, so the two columns would disagree about whether the record is complete.
- (b) Bound the id inside the path (rebuild the path from the 128-character id). The record would be a path that was never built
  or sent, and a caller-posted preview path has no id to bound.
- (c) Leave the path unbounded, as #284 deferred. A 10 000-character id writes a 10 000-character log line and column. The column
  still promises the path that was built, or its first 1280 characters.

### D2. The AI shape check refuses an id that ends in `.`

`TARGET_ID_SHAPE` becomes `/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/`: the same characters, the first not `.`, the last not
`.`. A single character is still allowed (there is no minimum, as before). `ispec.v1`, `int-1.2.3`, `draft_77`, `int-123-` and
`int_` are kept. `int-123.`, `int-123..`, `a.` and `ispec.v1.` are removed, and a target they empty is removed (`checkTarget`'s
existing outcomes, `trimmed` or `removed`).

Why refuse and not strip: #273 D6, an id is validated, never rewritten. A stripped id would name another resource than the one the
AI wrote. The extractor already gives the stripped id when the sentence has one, and when both paths resolve the same operation the
deterministic object replaces the AI's (`intent-resolution.ts:2383-2393`).

What it changes in practice: an AI id that ends in `.` could reach a result only where the AI's object survives the merge, and there
it was already held (Context). It no longer appears in the response, and a REST override of the held result can no longer send
`/intent/int-123.`. The caller is asked for the id instead. This is consistency with #284's extractor rule and defence in depth.

Alternatives: keep the shape (the AI and the extractor disagree, and the issue's request is to align them); strip the dot (D6).

### D3. The id-required condition reads the target through `targetIdOf`

The three key checks become `!targetIdOf(gatedResult.operation.target)`. `targetIdOf` is the dispatcher's own reading of "which id"
(`id || draftId || intentId || specId`), already used for the path (`buildConfirmationBody`, `operation-dispatcher.ts:52`) and the
audit row (`postedTargetId`). It has the same truthiness as the old `!a && !b && !c`, plus `id`. Only the condition changes.

Effect: a result with an id under `id` goes on to `evaluateDispatchGate`, which withholds it with the same warning and readiness as
the same id under `intentId` (Context: every branch that keeps the AI's object is held). The tests pin that equivalence for an
AI-only read and delete and a diverging read and delete. Nothing new becomes dispatch-ready, and no token is issued. A result with
no id under any key is still `TARGET_ID_REQUIRED`.

Alternatives:
- (a) Add `!target?.id` as a fourth check. Same behaviour, but a second statement of the key order `targetIdOf` owns; it also needs a
  cast, because `OperationTarget` does not declare `id`.
- (b) Leave the gate, since `target.id` is always held anyway. The result would still say it names no id while carrying one that
  `postedTargetId` records and `fillPath` would use (through a REST override).
- (c) Remove or remap `id` in the shape check. That changes #273's rule and the AI's object, and choosing a key per operation is a
  new rule (Open Questions).

### D4. The MCP round trip is recorded, not changed

An MCP caller that posts such a result back loses `target.id` (Context). Its override is refused with `MISSING_TARGET_ID` before any
confirmation body is built or signed (#284 D3b), and nothing is sent. That was so before this change too, and D3 does not change it:
the result was held before and is held after. A test pins it. Keeping `id` across MCP needs an MCP schema change, which is out of
scope (Open Questions). The user guide says to name the id under `intentId`, `draftId` or `specId`.

## Risks / Trade-offs

- [A reader of `request_path` or the log entry expects the whole path] → It is whole for every id of at most 128 characters. A
  longer one is already cut in `target_id`. The response's `request` and the sent request are whole. Documented.
- [A cut can split a percent escape at the end of the record] → The record is a prefix, by design (D1), and only for an id over 128
  characters or a caller-posted path.
- [An AI-only or diverging result that carried an id ending in `.` used to show it, and a REST override could send it] → It is
  removed, and the caller is asked for the id (D2).
- [A caller that read `TARGET_ID_REQUIRED` for an AI `target.id` now sees the hold's warning instead] → Both withhold and ask for an
  explicit operation and id. The hold is the answer the same id under `intentId` already got.
- [Rebase conflict with #294 in the M4 block] → This change edits only the condition lines (`intent-resolution.ts:4562-4564`) and
  the import. #294 edits the `guidance` assignments.

## Migration Plan

No migration: no schema, REST path, environment variable or database change. Rows written before the deploy keep their full
`request_path`. Rollback is reverting the change: the path is recorded unbounded again, an AI id ending in `.` is kept again, and a
`target.id`-only result is again `TARGET_ID_REQUIRED`. No data depends on the change.

## Open Questions

- Should an AI-written `target.id` survive the MCP round trip? Options: add `id` to the MCP target schema (an MCP schema change), or
  have the shape check drop or remap `id` (a change to #273's rule). This is the owner's decision. Until then the behaviour is D4:
  an MCP override of such a result is refused with `MISSING_TARGET_ID`, with no token and no request.

## Follow-ups (found, not fixed here)

- The `TARGET_DRAFT_REQUIRED` branch (`intent-resolution.ts:4527-4529`) checks only `target.draftId`. An AI `submitExistingDraft` or
  `authorSpecDraft` whose id is under `id` or `intentId` is asked for a draft id, though `fillPath` would fill `{draftId}` from it.
- A target with an id under both `id` and another key, with different values: the path uses `id`, and over MCP the posted `id` is
  stripped, so the rebuilt path names the other id. resolveIntent never makes such a result ready (it is held), but a REST override
  sends to the `id` value while the result also shows another id.
- Items 2 and 3 are covered at the unit and handler level only. An integration case needs the scripted AI stub, and
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` belongs to #294 this round.
