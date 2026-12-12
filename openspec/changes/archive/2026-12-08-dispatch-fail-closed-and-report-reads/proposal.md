## Why

Line numbers in this change are at `main` `c6ca6fd0`, before this change's own edit.

GitHub issue #328 records three dispatch decisions the owner delegated to the dispatcher on 2026-12-04. Each closes a gap a
previous change left open and documented:

1. **An unset base URL sends a confirmed dispatch to `http://localhost:3000`** (#319, PR #321). There are two defaults:
   `handleDispatchIntentToolInner` (`src/tools/dispatch-intent.ts:657-662`) and `executeRequest`
   (`src/clients/intent-management-client.ts:36`). #321 pinned that removing only one changes nothing
   (`tests/unit/tools/dispatch-unset-base-urls.test.ts`). Locally, port 3000 can be any process, and it receives the service's
   bearer token when one is set. **Decision: fail closed.**
2. **`target.id` is lost on the MCP round trip** (#295's open question, PR #299). `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`'s operation
   `target` names `intentId`, `draftId` and `specId` only (`src/tools/intent-resolution.ts:301-305`). `dispatchIntent`'s MCP input
   reuses that schema (`src/tools/dispatch-intent.ts:79-83`), so the parse removes an `id` that resolveIntent kept, and an override
   of such a result ends at `MISSING_TARGET_ID` (pinned by `tests/unit/tools/intent-resolution-target-id-gate.test.ts:113-139`).
   `MISSING_TARGET_ID_MESSAGE` (`src/tools/operation-dispatcher.ts:148-150`) and the conditional handler's message (`:437`) name
   fewer keys than `targetIdOf` reads (`:70-72`). **Decision: add an optional `id` to that `target`, and make the messages name
   every key.**
3. **The report reads are not dispatchable** (#284). `listIntentReports` and `getIntentReport` take `{intentId}` in their path
   (`catalogue/intent-operations.openapi.yaml:152-190`). `fillPath` fills only `{id}` and `{draftId}`
   (`src/tools/operation-dispatcher.ts:77`, `:177-183`), so since #292 `dispatchOperation` refuses both with
   `UNSUPPORTED_OPERATION` (`:328-338`). No classifier names them (`src/tools/operation-classifier.ts:33-37`, `:66-76`).
   **Decision: make them dispatchable when the target names the intent id, plus the report id for `getIntentReport`.**

## What Changes

- **Fail closed.** Both `localhost:3000` defaults are removed. `dispatchIntent` refuses with `status: "error"`, `error.code:
  "BASE_URL_NOT_CONFIGURED"` and a message that names the missing variable when the base URL of the operation's catalogue
  service is unset or empty. The refusal comes after every check of the posted input and before any confirmation body, token,
  preview or request is built: no request is built or sent, in every mode (real, dry run, `needs_confirmation`, read, override).
  The audit row records the call. An ID-MS operation still falls back to `IC_MS_BASE_URL`. `executeRequest` takes a required
  `baseUrl` and throws, without calling `fetch`, when it is empty. `resolveIntent` is unchanged.
- **`target.id` over MCP.** `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`'s operation `target` gains an optional `id: string`. This is an
  explicit, additive MCP schema change: it is the output schema of `resolveIntent` and, through `.partial().passthrough()`, part of
  `dispatchIntent`'s input schema. `MISSING_TARGET_ID_MESSAGE` names `target.id`, `target.draftId`, `target.intentId` and
  `target.specId`, and the report reads' keys. The conditional and destructive handlers return that message; the missing-id check
  runs once in `dispatchOperation`, before it routes.
- **Report reads.** In a catalogue path that names `{intentId}`, each placeholder is filled from the target key of its own name:
  `{intentId}` from `target.intentId` and `{id}` from `target.id` (the report id). Every other path keeps `targetIdOf`. Every id is
  encoded by the one rule `fillPath` already uses. `targetIdPathProblem`, `targetIdMissing` and `fillPath` read one mapping, so a
  report read without its ids is refused with `MISSING_TARGET_ID` before anything is built, in every mode. The deterministic
  classifier names `listIntentReports` / `getIntentReport` for a read that names reports, with the intent id ("reports for intent
  int-1") and the report id ("report rep-2 of intent int-1"). resolveIntent's `TARGET_ID_REQUIRED` condition asks
  `targetIdMissing`, so a report read without its ids is asked for them and is never dispatch-ready.
- The two catalogue summaries that say the report reads are "not NLP-classified" are corrected. Nothing else in the catalogue
  changes.
- Chart comments (`charts/values.yaml` `intent.dispatch`, `charts/templates/deployment.yaml`) say the new behaviour.

Not changed: every REST path; the audit table's schema; the token format and every signed path and body of an operation without
`{intentId}`; `targetIdOf`; the `/intentManagement/v5/*` proxy routes (they already answer 503 for an unset URL); the AI prompt;
`resolveIntent`'s readiness for an unset base URL.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: adds "A dispatch to a service whose base URL is unset is refused before anything is built",
  "A target id survives the MCP round trip" and "The report reads name their intent and report ids"; modifies "A dispatched
  path never carries an unfilled placeholder", "A dry run of a read reports that nothing was sent", "The request path is bounded
  where it is logged and stored"; replaces "The id-required renegotiation reads the target id the way the dispatcher does" (REMOVED)
  with "The id-required renegotiation asks for every id the path takes, read the way the dispatcher reads it" (ADDED), because
  its scenario "An MCP caller cannot post `target.id` back" is no longer true.

## Impact

- `src/tools/dispatch-intent.ts`: the base URL refusal (beside the target checks) and `imClientOptions`; the
  `MAX_RECORDED_REQUEST_PATH_LENGTH` comment. Not the override, confirmation or token flow (#237's region).
- `src/clients/intent-management-client.ts`: `ClientOptions.baseUrl` and `executeRequest`.
- `src/tools/operation-dispatcher.ts`: the placeholder mapping, `fillPath`, `targetIdPathProblem`, `targetIdMissing`,
  `MISSING_TARGET_ID_MESSAGE`, `dispatchOperation`'s missing-id check and the handlers' path building. Not the token helpers.
- `src/tools/operation-classifier.ts`: `OperationTarget.id`, the report branch of `classifyOperation`, header comments. Not
  `checkAiOperationObject` or `sanitizeAiOperationCandidates` (#327).
- `src/tools/intent-resolution.ts`: `target.id` in `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`; the read early return's id test; the
  `TARGET_ID_REQUIRED` condition; one comment. Not `keepsServiceGuidance`, the dispatch gate branch or the merge.
- `catalogue/intent-operations.openapi.yaml`: two `summary` strings.
- Tests, docs, chart comments and a changelog fragment: see `tasks.md`.
- Deployments: a deployment that dispatched with an unset base URL to something on `localhost:3000` must now set
  `IC_MS_BASE_URL` (and `ID_MS_BASE_URL`). The chart, the dev deployer and the integration runner already set both.
