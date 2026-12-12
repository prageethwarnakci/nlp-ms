## Why

Line numbers in this change are at `HEAD 6739867b` (`main` after #281), before this change's own edit.

GitHub issue #285 reports two status words that say something that did not happen. The unit that fixed #275 (PR #280) found both.
Neither changes a dispatch decision.

1. **The reasoning summary keys on the class label, not the catalogue class.** `buildReasoningSummary`
   (`src/tools/intent-reasoning-summary.ts:293`) returns no summary for a read, destructive or specification-authoring result. It
   decides "read or destructive" by `finalResult.operation.operationClass` (`:302`), which is the label on the returned object. Since
   #273 and #280, an AI operation object kept with a broken class carries the label `'unknown'`, even when its operation is a
   catalogued read or destructive one (`openspec/changes/keep-ai-operation-on-broken-core-fields/design.md`, the paragraph "One
   visible difference that is not a decision"). Such a result then gets a `reasoning` block, and
   `buildDeterministicPartialWarning` (`:340`) adds the non-gating `DETERMINISTIC_PATH_PARTIAL` warning, which the honest answer
   does not get. `tests/unit/tools/intent-resolution-operation-core-fields.test.ts:232-238` pins that difference today: an AI
   `deleteIntent` with a broken `operationClass`, beside a deterministic `getIntent`, gets
   `['DETERMINISTIC_PATH_PARTIAL', 'OPERATION_DIVERGENCE']`. The honest answer gets `['OPERATION_DIVERGENCE']`.

2. **A dry-run read reports `dispatched`.** `dispatchRead` (`src/tools/operation-dispatcher.ts:426-453`) does not read
   `options.dryRun`. It always returns `status: 'dispatched'` with reason `READ_NO_CONFIRMATION_NEEDED`. The other three handlers
   return `status: 'dry_run'` on a dry run (`:340`, `:400`, `:493`). `dispatchIntent` hands a dry-run outcome back unchanged
   (`src/tools/dispatch-intent.ts:588-602`) and sends nothing. So a dry-run `getIntent` or `listIntents` answers
   `status: "dispatched"` to the MCP and REST caller, and writes `outcome: 'dispatched'` to the dispatch audit row (`:734`), although
   no request left the service. `tests/integration/tools/dispatch-intent-no-bearer-in-response.test.ts:116-118` records the quirk and
   does not assert the status because of it.

## What Changes

- `buildReasoningSummary` decides "read or destructive" by the catalogue class of the returned operation
  (`getOperationMeta(operation)?.safetyClass`, `src/tools/operation-catalogue.ts:99`). It falls back to the label only for an
  operation the catalogue does not hold (`unknown`, or any other uncatalogued name). The specification-authoring check by name
  (`:271`, `:302`) is unchanged. For every honest result, the label is the catalogue class: the classifier writes it that way
  (`make()`, `src/tools/operation-classifier.ts:153`), and the prompt asks the AI for the same. So the summary, and the warning
  that depends on it, do not change for any honest result.
- `dispatchRead` returns `status: 'dry_run'` with reason `READ_DRY_RUN` when `dryRun` is set. It builds the same GET request it
  builds today. A real read is unchanged (`dispatched`, `READ_NO_CONFIRMATION_NEEDED`). `dry_run` is already in the status
  vocabulary of the dispatcher (`operation-dispatcher.ts:219`), of `DispatchIntentResult` (`dispatch-intent.ts:118`) and of the MCP
  output schema (`:151`). No schema gains or loses a value. The design lists every reader of the word and shows that none depends on
  `dispatched` for a dry run.

Not changed: the MCP tool schemas, the REST paths and shapes, which operation is dispatched, the readiness and confirmation
decisions, the token, every gating warning, what a dry run sends (nothing), the request a dry run previews, and audit rows already
written.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`: the summary recognises a read or destructive result by the catalogue class of its operation.
- `dispatch-confirmation-gate`: a dry run of a catalogue read reports `dry_run`, like every other dry run.

## Impact

- Code: `src/tools/intent-reasoning-summary.ts` (`buildReasoningSummary`), `src/tools/operation-dispatcher.ts` (`dispatchRead`).
- Tests: `tests/unit/tools/intent-resolution-reasoning-status.test.ts`, `tests/unit/tools/intent-resolution-operation-core-fields.test.ts`,
  `tests/unit/tools/operation-dispatcher.test.ts`, `tests/unit/tools/dispatch-intent-dry-run-read.test.ts` (new), and
  `tests/integration/tools/dispatch-intent-no-bearer-in-response.test.ts` (now asserts the status).
- Docs: `docs/analysis/intent-resolution-pipeline.md`.
- Data: a dispatch audit row for a dry-run read records `outcome: 'dry_run'` from the deploy on. Rows written before it keep
  `dispatched`. They are told apart by `http_status` and `downstream_response`, both null.
