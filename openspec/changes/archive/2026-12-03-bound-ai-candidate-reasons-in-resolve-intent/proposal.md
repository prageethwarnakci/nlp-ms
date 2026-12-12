## Why

Line numbers in this change are at `HEAD 84dcbde7` (`main` after #255), before this change's own edit.

When an operation is ambiguous, `resolveIntent` returns the competing operations the resolved operation carries in
`operation.candidates[]`. Each entry can carry a `reason`. The AI model can write that text: the prompt never asks
for a `reason` inside a candidate (`prompts/intent-resolution.md:106-108` and `:147` ask for `{operation, confidence}`),
but the AI's JSON is parsed with no shape check, and nothing bounded what it put there. Issue #257 recorded the
symptom: the text reaches the caller in `operationCandidates[].reason` and in `guidance`, and the log line for it
carries the whole array. It came out of #239 channel 6 (PR #253, design D4) and the structured-AI-field list that PR #250
left open.

**Observed, on the unmodified code.** A handler-level test through the real `handleResolveIntentTool` with a scripted AI
answer (the shared harness `tests/unit/tools/helpers/reasoning-summary-harness.ts`) puts a 5,000-character reason and a
credential-looking reason (`Authorization: Bearer sk-live-... password=...`) in `operation.candidates[]`. They reach, in
full and unmasked:

- `operation.candidates[].reason` in the response. **The issue does not name this one.** The AI's `operation` object is
  the result's `operation`, so the same text is in the response before the M4 block copies it anywhere;
- `operationCandidates[].reason` (the list the service builds, `intent-resolution.ts:4346-4350`);
- `guidance` (`:4352`): 5,121 characters in the probe;
- the info log `Dispatch blocked: ambiguous operation` (`:4354`), which logs the whole array.

They did not reach the audit row (`buildResolutionAuditData` stores the operation's name, service and class only).
The text reaches the response on every path where the AI's `operation` is the one kept (the AI is the only path that
resolved, or the two paths name different operations), and not where the deterministic operation replaces it (both name
the same operation). On a `refinementNeeded: true` response the M4 block does not run at all, and the text is still
returned in `operation.candidates[].reason`. `design.md` has the table.

**The issue's open question, answered.** Yes: the deterministic classifier writes service-owned reasons into the same
field (`src/tools/operation-classifier.ts:265-268` and `:326-329`: "create verb detected", "delete verb also detected",
"definite reference to a service, no explicit draft", "could be create-then-acknowledge"). When the deterministic
operation is the one kept, `operationCandidates[].reason` and `guidance` carry exactly those strings (observed). So the
bound must leave short service text byte for byte unchanged, and a test pins that.

Why it matters: the service presents `operationCandidates`, `guidance` and its own log lines as its own findings, so a
UI or an agent may show or act on the text, and an operator may trust it. The impact is low (the result is already held as
ambiguous; this is not a dispatch bypass), and it is the caller-visible slice of the list #250 left open.

## What Changes

- **Bound the reason once, where the AI's JSON is cleaned.** A new helper `boundOperationCandidates` in
  `src/tools/operation-classifier.ts` is called from `validateAIResolvedResult` (`intent-resolution.ts`, the one place
  the AI's parsed JSON becomes a result, called once at `:2660`). Every reader downstream then sees bounded text: the
  response's `operation.candidates`, the service-built `operationCandidates`, the `guidance` join and the log. The M4
  block is not edited.
- **What "bound" means for a candidate `reason`.** A string is passed through `boundAiText(reason, MAX_AI_TEXT_LENGTH)`:
  one line, best-effort credential masking, at most 500 characters including a `...(truncated)` marker. A short,
  one-line reason with nothing credential-shaped in it, which is every reason the service writes (the longest is 50
  characters), comes out identical. A `reason` that is not a string, or is empty once normalised, is removed (the
  guidance then names the operation, as it already does for a candidate without a reason).
- **Bound the number of entries.** At most `MAX_OPERATION_CANDIDATES` (8) candidates are kept, from the front, because the
  entry count multiplies the text: a 500-character bound with 10,000 entries is still megabytes in `guidance`. An honest
  list has two (the deterministic classifier) and the prompt offers the model seven operations.
- **Count-only log at the bound.** When the helper changes anything, one info line records how many entries were cut and
  how many reasons were rewritten or removed, never the text.
- The classifier's own parse of an AI answer (`normalizeAIOperation`, used by the evaluation harness and by
  `classifyOperationAI`, which `resolveIntent` does not call) uses the same helper, so wiring it in later cannot bring the
  problem back.
- **Behaviour change (no schema change).** A caller sees a candidate `reason` of at most 500 characters on one line with
  credential shapes masked, and at most 8 candidates, where it used to see whatever the AI wrote. Every response the
  service itself would have given is unchanged byte for byte.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, the M4 block, the merge, or any dispatch decision.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `operation-ambiguity-candidates`: adds the requirement that an AI-written candidate `reason` is bounded before it is in a
  response, the guidance or a log, and that the service's own reasons are unchanged.

## Impact

- `src/tools/operation-classifier.ts`: the helper, `MAX_OPERATION_CANDIDATES`, and one call in `normalizeAIOperation`.
- `src/tools/intent-resolution.ts`: one block of about ten lines in `validateAIResolvedResult` (after the
  incomplete-operation check, `:646`). It does not touch the regions the parallel #256 work edits (`:3660`,
  `:4280-4291`) or the M4 block.
- Tests: a new handler-level unit file `tests/unit/tools/intent-resolution-candidate-reason-bound.test.ts` (shared harness),
  a unit file for the helper, `tests/unit/tools/operation-candidate-reason-bound.test.ts`, and one added phase in
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` for the CI job `ai-stub`.
- Docs: `docs/analysis/intent-resolution-pipeline.md`; changelog fragment
  `changelog.d/bound-ai-candidate-reasons-in-resolve-intent.bugfix.md`.
- Callers: a client that relied on a candidate `reason` longer than 500 characters, on a second line, or on more than 8
  candidates gets less. Nothing in this repository does (`grep` over `src/`, `tests/` and `packages/` finds no reader of
  candidate reason text; `dispatch-intent.ts:344` and `:364` and `intent-reasoning-summary.ts:438` read only the count).
- Out of scope, and still open (listed in the PR): the other structured AI fields from the #250 design
  (`candidates[].serviceType`, `matchedAlias`, `domainKey`, `operation.reason`, `operation.confidenceReason`,
  `operation.target.*`, `constraints.*`, `renegotiationReason`); `operation.candidates[].operation` and `.confidence`,
  which the resolveIntent path does not validate (`design.md` D8); channel 2 of #239 (the AI's top-level `guidance`).
