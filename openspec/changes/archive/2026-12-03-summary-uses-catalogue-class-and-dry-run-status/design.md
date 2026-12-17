## Context

See `proposal.md` for the motivation. Line numbers are at `HEAD 6739867b` and were re-read for this change. The question
for each item is the same: what word does the service say, who reads it, and what changes if the word is true.

### Item 1: where the reasoning summary decides "read or destructive"

`buildReasoningSummary` (`src/tools/intent-reasoning-summary.ts:293-303`) returns `undefined`, no summary, when the returned
operation is a read, a destructive one, or authors a specification. It reads `operation.operationClass` (the label on the
returned object) for the first two (`:302`) and the operation name for the third (`SPECIFICATION_AUTHORING_OPERATIONS`, `:271`).
`applyReasoningFields` (`:465`) calls it once per request, inside a `try` that strips the fields on any throw (`:481`, `:508`),
and `buildDeterministicPartialWarning` (`:340`) returns nothing without a summary (`:346`). So a result with no summary has no
`DETERMINISTIC_PATH_PARTIAL` either.

Where the label and the catalogue class can differ on a result that reaches this function:

| Source of the returned operation | Label | Catalogue class of its `operation` |
|---|---|---|
| The deterministic path (`make()`, `operation-classifier.ts:145-161`) | `meta?.safetyClass ?? 'unknown'` | the same value |
| An honest AI answer (`prompts/intent-resolution.md:130,144` asks for the four classes) | the AI's class, equal to the catalogue's | the same value |
| An AI answer with a broken class, kept since #275 (`checkAiOperationObject`, `operation-classifier.ts:610`; design of `keep-ai-operation-on-broken-core-fields`, D2) | `'unknown'` | the operation's own class (`read`, `destructive`, ...) |
| An AI answer with a class outside the vocabulary, kept since #271 (same function) | `'unknown'` | the operation's own class |
| An AI answer with a valid class that is the wrong one (a write labelled `read`) | the wrong class | the operation's own class |
| An operation the catalogue does not hold (`unknown`, an invented name that #273 turned into `unknown`) | `'unknown'` (or whatever valid label was written) | none: `getOperationMeta` returns `undefined` |

The rows 3 and 4 are the issue. `tests/unit/tools/intent-resolution-operation-core-fields.test.ts:232-238` shows today's result
through the real handler: an AI `deleteIntent` with a broken `operationClass`, beside a deterministic `getIntent`, is held as
`OPERATION_DIVERGENCE` (the honest answer's decision) and also carries `DETERMINISTIC_PATH_PARTIAL`, which the honest answer
does not. The "One visible difference that is not a decision" paragraph of
`openspec/changes/keep-ai-operation-on-broken-core-fields/design.md` named it, and Engram `architecture/ai-operation-object-shape-check`
(id 915) lists it as an open follow-up.

### Item 2: where a dry-run read's status is made and read

`DispatchOptions.dryRun` (`src/tools/operation-dispatcher.ts:237`) is read by three of the four handlers, which return
`status: 'dry_run'` (`dispatchCreate` `:340`, `dispatchConditional` `:400`, `dispatchDestructive` `:493`). `dispatchRead`
(`:426-453`) never reads it: it returns `status: 'dispatched'`, reason `READ_NO_CONFIRMATION_NEEDED`, with the request it built. That
is the only place a dry run can come back as `dispatched`. Confirmed in code, not only from the #275 unit's report: the three
`dry_run` returns above, and the one return of `dispatchRead`.

Every place that makes or reads the word. `dispatchOperation` has one caller in `src/` and none in `packages/` (searched for
`dispatchOperation`, `dry_run`, `dryRun` and `DispatchOutcome`).

| Place | What it does with the status | Reads `dispatched` for a dry run? |
|---|---|---|
| `dispatch-intent.ts:575-602` (the one caller) | `if (dryRun \|\| status !== 'dispatched')` returns the outcome as it is, before anything is executed; the execution path below it is reached only when `dryRun` is false | No. The branch is keyed on `dryRun` first, so the decision not to execute does not depend on the word |
| `dispatch-intent.ts:118` (`DispatchIntentResult`) and `:151` (`DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA`, registered at `src/interfaces/mcp.ts:337`) | the status union and the MCP output enum | They already list `dry_run`; no value is added or removed |
| `src/interfaces/rest-api.ts:389`, `src/interfaces/routes/index.ts:191-199` | `POST /api/v1/nlp/dispatches` passes the tool's result through `handleToolExecution`; the response schema is the generic `ToolExecutionResponseSchema` | No enum on the REST side |
| `dispatch-intent.ts:734` (the audit row) | `outcome: result.status` into the `dispatches.outcome` column, `TEXT` with no constraint (`migrations/002_create_dispatches_table.sql:12`) | The row says what was returned. `GET /api/v1/nlp/audit/dispatches?outcome=` is an exact-text filter (`src/db/audit-query-service.ts:80`); its description says "dispatched/rejected/error/..." (`src/interfaces/schemas/audit.ts:30`) and the route says "what was actually dispatched" (`routes/index.ts:234`). A dry-run read counted as dispatched there is the bug |
| `src/interfaces/mcp.ts:336` | a comment | No |
| Docs and specs | `docs/nlp-dev-cluster-commands.md:675` ("Expected: `status: "dry_run"`"), `openspec/specs/dispatch-confirmation-gate/spec.md:168,185` (dry run of a write: `dry_run`), `docs/analysis/intent-resolution-pipeline.md:371` ("A dry-run sends nothing and previews the posted request") | All say a dry run is `dry_run`. None says a dry-run read is `dispatched` |
| `openspec/changes/audit-accepted-dispatch-overrides/specs/dispatch-override-audit/spec.md:52-56` (another change, not edited here) | a dry run of a read with an override records "whatever a dry run of a read returns today (`dispatched` ...)" | It does not fix the word: it says "whatever it returns today", so it follows the dispatcher. Its parenthetical becomes out of date; reported as a follow-up |
| Tests that pin the quirk | `tests/unit/tools/dispatch-intent-override-audit.test.ts:268-281` (a dry run with an override on a read is "recorded as dispatched"), `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts:626` (`overrideStatus: 'dispatched'` for a dry-run read), `tests/integration/tools/dispatch-intent-no-bearer-in-response.test.ts:116-118` (the status is "deliberately not asserted" because of it) | They pin the quirk and are updated; none is a contract a caller can rely on |

No schema, response field, documented value or caller outside these tests reads `dispatched` for a dry run.

## Goals / Non-Goals

**Goals**
- A result whose operation is a catalogued read or destructive one gets no reasoning summary and no `DETERMINISTIC_PATH_PARTIAL`,
  whatever class label the AI wrote.
- A dry run of a read says `dry_run`, in the dispatcher result, the tool result and the audit row.
- No honest result changes: not its summary, its warnings, its decision, its token or its request.

**Non-Goals**
- Any dispatch decision, gating warning, token, readiness or request. A dry run still builds and returns the same GET; a real
  read is still `dispatched` and still sent.
- The MCP tool schemas and the REST paths and shapes (no value is added to an enum).
- The label itself: the AI's `operationClass` stays `unknown` where #271/#275 set it; only the summary stops keying on it.
- Rows already in the `dispatches` table.
- `dispatchRead` setting an `If-Match` or fetching anything: a dry run sends nothing.

## Decisions

**D1. The summary decides by the catalogue class of the returned operation, and falls back to the label only for an uncatalogued
operation.** `const catalogued = getOperationMeta(operation)?.safetyClass; const cls = catalogued ?? operationClass`. The
specification-authoring check by name is untouched. `getOperationMeta` is a `Map` lookup, so any `operation` value (the AI's is a
catalogued name or `unknown` since #273) is safe, and the function stays inside `applyReasoningFields`'s `try`. Importing
`operation-catalogue` adds no import cycle: that module imports only types from `operation-classifier` (`operation-catalogue.ts:19`)
and nothing from `intent-resolution` or this module. Alternatives:
- (a) Keep the label (today). Rejected: it is the issue, and the rest of the service already trusts the catalogue over the label
  (`dispatch-intent.ts:454-469`, the merge's class check).
- (b) Skip when the label OR the catalogue says read/destructive. Rejected: it fixes the issue's case but keeps trusting a label the
  service no longer trusts for a write labelled `read` (that result went through entity resolution, as every write does, and its
  summary is meaningful).
- (c) Catalogue only, with no fallback (an uncatalogued operation is never skipped). Rejected: the brief and the issue say to fall
  back to the label, and for an uncatalogued operation the label is the only information there is. The fallback changes nothing for
  any result that exists today: the uncatalogued results are `unknown` with label `unknown`.

Effect on each row of the table in Context: rows 1 and 2 (honest) are unchanged; rows 3 and 4 become the honest answer's
(no summary, no warning); row 5 (a write labelled `read`) now gets a summary and, when the deterministic path only partly agrees,
the non-gating warning, where it had neither (the label no longer decides; the decision was already withheld by the class check);
row 6 is unchanged.

**D2. A dry-run read returns `dry_run` with reason `READ_DRY_RUN`.** The word is used by no one as `dispatched` (the table in
Context), the status vocabulary already holds `dry_run`, and the documentation says a dry run is `dry_run`. So the word itself is
corrected, as the issue proposes, and no additive field is needed: an additive indicator (`dryRun: true` beside `dispatched`) would
need a new key in `DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA`, a schema change this work may not make, to keep a word nobody reads.
Reason `READ_DRY_RUN` follows `DESTRUCTIVE_DRY_RUN` (`:499`) and is 12 characters, well inside the 64-character identifier bound
that `tests/unit/core/bound-ai-text.test.ts` checks every `reason` literal against. A real read keeps `dispatched` and
`READ_NO_CONFIRMATION_NEEDED`. The handler's `dryRun` check goes first and builds the same request in both cases, so the
request, path encoding and the `INVALID_TARGET_ID` refusal (made earlier, in `dispatchOperation`, `:274`) are untouched.
Alternatives:
- (a) Keep `dispatched` and add an additive field. Rejected as above: no reader of the word, so the field would be a second
  way to say what the word should say, plus a schema change.
- (b) Keep the reason `READ_NO_CONFIRMATION_NEEDED` and change only the status. Rejected: the reason says why the status is what it
  is, and "no confirmation needed" is no longer why. The other dry-run branches have their own reason (create has none).
- (c) Return `dry_run` from `dispatchOperation` for every dry run in one place, after the routing. Rejected: it would touch the
  other three handlers, which are right, and the dispatcher region another unit (#284) edits (`fillPath`).

**D3. Audit rows already written are not rewritten.** The column is free text and no code reads it back. Rows for dry-run reads
before the deploy say `dispatched` with `http_status` and `downstream_response` null; from the deploy on they say `dry_run`. No
migration, as no schema changes.

**D4. Tests** (TDD, each new test RED on the unmodified code first):
- `tests/unit/tools/intent-resolution-reasoning-status.test.ts` (pure function; shared `reasoning-summary-harness.ts` for the
  handler row): every catalogued operation with its catalogue label produces the summary the label rule produced (pinned as a
  table written out in the test, not computed from the code under test); a catalogued read or destructive operation with a label
  `unknown`, a label outside the vocabulary or a wrong valid label produces none; a catalogued write labelled `read` produces one;
  an uncatalogued operation falls back to the label both ways.
- `tests/unit/tools/intent-resolution-operation-core-fields.test.ts:232-238`: the read-divergence row now expects the honest
  warnings for every shape (it pinned the bug).
- `tests/unit/tools/operation-dispatcher.test.ts`: a dry-run read of each catalogue read operation is `dry_run` with a GET and the
  `READ_DRY_RUN` reason and no response; a real read is unchanged.
- `tests/unit/tools/dispatch-intent-dry-run-read.test.ts` (new, on `dispatch-intent-harness.ts`): through
  `handleDispatchIntentTool`, with and without `override`, the tool result, the audit row and "nothing was fetched" for a dry-run
  read; a real read still `dispatched` and fetched once.
- Existing pins updated: `dispatch-intent-override-audit.test.ts:268-281`, `intent-resolution-ai-only-dispatch-gate.test.ts:601,626`,
  and `dispatch-intent-no-bearer-in-response.test.ts` (now asserts the status; runs in CI only).

## Risks / Trade-offs

- [A caller outside this repository matched on `status === "dispatched"` for a dry-run read] → it cannot tell a dry run from a
  real read by the word today, and the documentation promises `dry_run`; the schema already allows it. A caller that wants to
  know a read happened now gets a truthful answer. Stated in the changelog fragment.
- [An audit query for `outcome=dispatched` now returns fewer rows] → the rows it stops returning are the ones that sent nothing.
- [A write labelled `read` by the AI now gets a summary and possibly `DETERMINISTIC_PATH_PARTIAL`] → non-gating
  (not in `DISPATCH_GATING_WARNING_REASONS`), the result is already withheld by the class check, and the summary is true: it went
  through entity resolution.
- [`getOperationMeta` throws if the catalogue file is unreadable] → it throws at startup in every other path first
  (`getOperationCatalogue` is loaded by the classifier); here it sits inside `applyReasoningFields`'s `try`, so the worst case is
  the fields being omitted, as for any failure in that block.
- [Merge conflict with #284 in `operation-dispatcher.ts` or `dispatch-intent.ts`] → this change edits only `dispatchRead` and, in
  the other file, nothing; #284's regions are `fillPath`, `extractIdAfter` and the path code.

## Failure modes considered

- Backward compatibility: a real read, a write and every other dry run are byte-identical; an honest result's summary and warnings
  are identical (pinned over the whole catalogue).
- Data drift: if the catalogue reclassifies an operation, the summary follows it, as the dispatcher and the merge already do.
- Hostile input: an `operation` of any type reaches a `Map.get`; no throw, no iteration.

## Migration / Rollback

No migration: no schema, REST path, environment variable or database change. Rollback is reverting the commit; a dry-run read
then answers `dispatched` again and the broken-class read gets the extra warning again.

## Open Questions

1. Whether `openspec/changes/audit-accepted-dispatch-overrides` (implemented, not archived) should have its parenthetical
   "(`dispatched` ...)" updated before it is archived. Not decided here: that change's folder is not edited by this one; its
   wording is conditional ("whatever a dry run of a read returns today"), so nothing is false until it is archived. No contract,
   behaviour or data is affected either way.
