## Why

Line numbers in this change are at `HEAD de29b4cf` (`main` after #267), before this change's own edit.

GitHub issue #271 (found by the unit that fixed #265, PR #269) says that on the `resolveIntent` AI path the AI's top-level
`operation` object is shape-checked on three fields only (`intent-resolution.ts:638-645`: `operation` and `operationClass` must
be strings, `inScope` a boolean). One of its items (a missing `operation.confidence` fails the output schema) had been run; the
rest were read from the code. A handler-level probe through the real `handleResolveIntentTool` (the shared scripted-AI harness,
`tests/unit/tools/helpers/reasoning-summary-harness.ts`), on the unmodified code, on the three paths where the result keeps the
AI's `operation` (both resolved with different operations, only the AI resolved, neither resolved), reproduces every item and
three the issue does not name:

- **An output-schema failure: reproduced** for a missing, `null` or string `confidence`; a missing, numeric or unknown
  `service` (`'evil-ms'`); a non-string `reason` or `confidenceReason`; a non-object `target`; a non-string `target.*`. On all
  three paths the response fails `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:255-283`), which the MCP tool registers as its
  `outputSchema` (`src/interfaces/mcp.ts:366`), so an MCP caller gets a protocol error instead of a result.
- **Unbounded AI text: reproduced.** A 5,000-character or credential-shaped `operation.operation` reaches the response, the
  audit row (`operation_name`, `:4237`) and the `Operation classified` log line (`:4397-4403`), and on the both-resolved path the
  `AI and regex disagree on operation classification` warning (`:2360`). The same text in `reason`, `confidenceReason` or any
  `target` id reaches the response.
- **Not in the issue: `operationClass`** is only type-checked too: the same text reaches the response, the audit row
  (`operation_class`, `:4238`) and the `Operation classified` line.
- **Not in the issue: an AI `target` id reaches the dispatch request path.** With `override: true`, `dispatchIntent` builds the
  request from the posted result's target (`targetIdOf` and `fillPath`, `operation-dispatcher.ts:68-75`), so an AI-written
  `target.intentId` of `../../admin/x?y=1` became the path `/intentManagement/v5/intent/../../admin/x?y=1`, and a
  credential-shaped one went into the path as written. Nothing on the `resolveIntent` path checks an AI target id.
- **Not in the issue: an extra key** on the operation object, or on its `target`, reaches the response.
- **The `:644` warning logs the AI's whole `operation` object**: reproduced with a credential in `reason`.
- **The existing fallback can release a hold.** When the three-field check treats the AI's `operation` as absent, the merge uses
  the deterministic operation (`:2292-2304`). On the both-resolved path the probe's AI answer named `submitExistingDraft` with
  `inScope` missing; the result became the deterministic `createIntent`, **dispatch-ready with a signed token**, where the same
  answer with `inScope` present is held by `OPERATION_DIVERGENCE`. That is why this change does not extend the fallback to the
  new fields (design D2).

The full table is in `design.md`. Whether the live model ever writes these shapes is not determinable here.

## What Changes

- **One check where the AI's JSON is cleaned, next to the existing one.** `validateAIResolvedResult` keeps its three-field check
  (an `operation` whose `operation`, `operationClass` or `inScope` has the wrong type is treated as absent, as today). Right after
  it, a new helper, `checkAiOperationObject` (`src/tools/operation-classifier.ts`), checks every other field of a kept
  object, before #269's candidate check and before anything reads the object.
- **A broken required field gets the service's own value; the AI's operation is not dropped.**
  - `operation`: a name that is not a catalogued operation (`isValidOperation`, the rule #269 applies to each candidate and
    `normalizeAIOperation` applies already) becomes the classifier's `unknown` sentinel.
  - `operationClass`: a value outside the class vocabulary (`create`, `conditional`, `read`, `destructive`, `unknown`) becomes
    `unknown`.
  - `service`: a value other than `ic-ms` or `id-ms` becomes the catalogue's service for the named operation (`ic-ms` for
    `unknown`), the rule the classifier's own `make()` uses.
  - `confidence`: a value that is not a finite number becomes `0`, the value both of its readers already substitute for a
    missing one (`dispatch-intent.ts:343`, `intent-reasoning-summary.ts:437`) and the classifier's own "no confidence".
- **An optional field is bounded, validated or removed.**
  - `reason` (a machine reason: `defined`, `inferred`, ...) is kept only if `boundAiText(reason, MAX_AI_IDENTIFIER_LENGTH)`
    leaves it unchanged (one line, nothing masked, at most 64 characters); otherwise it is removed. It is never rewritten,
    because `reason === 'defined'` is an exact-equality gate (`:4291`, `:4493`).
  - `confidenceReason` (prose) is bounded with `boundAiText(..., MAX_AI_TEXT_LENGTH)`; removed if not a string or empty after.
  - `target`: validated, not bounded. Each of `id`, `intentId`, `draftId`, `specId` is kept only if it is a string of at most 64
    characters that starts with a letter or digit and holds only letters, digits, `.`, `_` and `-`; anything else is removed,
    as is any other key, and a `target` the check empties. A non-object `target` is removed.
  - `null` in an optional field is left as it is (the prompt's own example writes `"reason": null`; `wrapMcpResponse` drops it).
  - Any key outside the operation object's own nine is removed.
- **Logs carry names and types, never values.** The `:644` warning logs the received type of the object and of each of its three
  checked fields. The new check writes one info line, `AI operation object checked`, only when it changed something, with each
  changed field's outcome and received type and a count of removed keys.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, the merge, the M4 block, the dispatch gate, or any dispatch decision,
  readiness, token or warning for an honest answer (one in the prompt's shape comes back as the same object, with no log line).

## Capabilities

### New Capabilities
- `ai-operation-object-shape`: the AI-written top-level `operation` object is checked field by field before a caller, a log or
  the audit row sees it, a broken field never makes the response violate the tool's output schema, and the check never releases a
  hold.

### Modified Capabilities
(none)

## Impact

- `src/tools/operation-classifier.ts`: the helper `checkAiOperationObject` and its constants. `normalizeAIOperation`,
  `sanitizeAiOperationCandidates` and `make` are unchanged.
- `src/tools/intent-resolution.ts`: `validateAIResolvedResult` only: the three-field check's log payload (`:644`) and one new block
  right after it (before #269's block at `:647`), plus the import line (`:28`). Not the merge, the M4 block, the guidance block
  (`:684-701`) or the merge paths a neighbouring change (#270) works on.
- Tests: a handler-level unit file `tests/unit/tools/intent-resolution-operation-object-shape.test.ts`, a helper-level unit file
  `tests/unit/tools/operation-object-check.test.ts`, two assertion helpers moved into
  `tests/unit/tools/helpers/operation-candidates-harness.ts` (the #269 test file imports them instead of defining them), and one
  added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`).
- Docs: `docs/analysis/intent-resolution-pipeline.md`; changelog fragment
  `changelog.d/check-ai-operation-object-in-resolve-intent.bugfix.md`.
- Callers: a client that read an AI-written operation name outside the catalogue, a class outside the vocabulary, a malformed
  target id, a `reason` the bound would change, or an extra key gets the service's value or nothing instead. A non-catalogued
  name now reaches the M4 block as `unknown`, so the response asks for an explicit action (`OPERATION_UNDETERMINED`) instead of
  naming an operation the service cannot run; dispatch is withheld either way.
- Out of scope, reported as follow-ups: the existing fallback's hold release above; an AI `service` or `operationClass` that is a
  valid value but disagrees with the catalogue; a range check on `confidence`.
