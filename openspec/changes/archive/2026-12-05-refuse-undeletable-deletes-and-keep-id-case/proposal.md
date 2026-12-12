## Why

Line numbers are on `main` at `aa3a56c2`, before this change, unless another commit is named.

GitHub issue #343 reports two defects in the deterministic classifier, `classifyOperation` (`src/tools/operation-classifier.ts`),
both reproduced by calling it directly:

| Text | Result on `aa3a56c2` |
|---|---|
| `delete report rep-2 of intent int-1` | `deleteIntent`, target `{ intentId: "int-1" }`, confidence 1 |
| `remove report REP-9 for intent INT-ABC1` | `deleteIntent`, target `{ intentId: "int-abc1" }`, confidence 1 |
| `get intent INT-ABC123` | `getIntent`, target `{ intentId: "int-abc123" }` |
| `show report Rep-7 of intent Int-42` | `getIntentReport`, target `{ intentId: "int-42", id: "rep-7" }` |

1. **A request to delete a report deletes the intent.** The destructive branch (`operation-classifier.ts:262-265`) takes the id
   after "intent" and returns `deleteIntent` with confidence 1 and `reason: "defined"` whatever else the text names. No operation
   deletes a report (`IntentOperation` has none; the catalogue's IC-MS surface has none), so a request to delete a report becomes
   a confirmed DELETE of the whole intent. The same branch reads "remove the intent specification draft ispec-draft-1" as
   `deleteIntent` of `ispec-draft-1`: the classifier names no operation that deletes a specification either.
2. **Ids are lowercased.** Every `extractIdAfter` call is given `cleanedLower` (`:237`, used at `:263`, `:295`, `:302`, `:326`,
   and `classifyReportRead` at `:294`), so `INT-ABC123` becomes `int-abc123`. The IC-MS/ID-MS contract types every id as a plain
   string with no pattern (`catalogue/intent-operations.openapi.yaml:79-82`, `:155-158`, `:178-181`, `:226-229`, `:263-266`), so
   nothing says ids are lowercase. The stub IC-MS issues report ids with capitals (`IR-<uuid>-001`,
   `tests/integration/infrastructure/stub-ic-ms-server.js:107`), and a lowercased one names no report there.

## What Changes

- `classifyOperation`: a delete that names a report or a specification (anywhere in the text, in any case, also joined to
  other text by punctuation, as in `intent-report`; the id the delete targets is never read as one) is the `unknown`
  operation with `reason: "unsupported"`, confidence 0, no target, and a `confidenceReason` that says what was asked and how to
  ask for the intent instead. Every other delete is `deleteIntent` as before. New export `UNSUPPORTED_REQUEST_REASON` and the
  predicate `isUnsupportedRequest`.
- `classifyOperation`: every id is read from the text as typed (emoji stripped), never from its lowercased copy, on every branch:
  delete, read, report read, specification activation and draft submission. The nouns are still matched in any case.
- `resolveIntent` (`src/tools/intent-resolution.ts`): `doIntentResolution` sends such a request through the deterministic path
  only, before the no-AI branch and the AI call; `intentRegexResolution` returns it as a refinement whose `guidance` is the
  classifier's reason, before any knowledge-base search. It records no reasoning context, so the result has no `reasoning`.
- User guide and pipeline analysis document both behaviours.

Not changed: every MCP tool schema and REST path; the dispatch gate and `dispatchIntent` (the refused result is refused by
their existing rules: `DISPATCH_NOT_READY`, and `OVERRIDE_NOT_ALLOWED` for confidence 0); the AI prompt; the AI path's target-id
check (`TARGET_ID_SHAPE` already keeps case); `aiOnlyResultIsCorroborated` (it compares ids exactly, so an AI that copies a
mixed-case id now matches the deterministic one); the create-or-delete ambiguity of a text with both verbs.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `dispatch-confirmation-gate`: two added requirements, "A delete that names something no operation deletes is not deleteIntent"
  and "An extracted id keeps the case of the request text".
- `resolution-reasoning-summary`: "The result reports which resolution paths succeeded" omits `reasoning` for such a request too.

## Impact

- `src/tools/operation-classifier.ts`, `src/tools/intent-resolution.ts`.
- Tests: `tests/unit/tools/classifier-report-delete-and-id-case.test.ts` (new),
  `tests/integration/tools/dispatch-target-id-path.test.ts` (one workflow case).
- Docs: `docs/nlp-natural-language-guide.md`, `docs/analysis/intent-resolution-pipeline.md`; changelog fragment.
- Callers: a delete of a report or a specification is no longer a confirmed `deleteIntent`; a caller that relied on lowercased
  ids from the classifier now gets the id as typed.
