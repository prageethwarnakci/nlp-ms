## Why

Line numbers in this change are at `HEAD 3dcbfb70` (`main` after #262), before this change's own edit.

GitHub issue #265 (from design D8 of `bound-ai-candidate-reasons-in-resolve-intent`, PR #259) says that on the `resolveIntent`
AI path an entry of the AI's `operation.candidates[]` is checked for nothing but its `reason`: its `operation`, its
`confidence`, and the type of `candidates` itself are whatever the model wrote. The issue's three impact items were read from
the code, not run. A handler-level probe through the real `handleResolveIntentTool` (the shared scripted-AI harness,
`tests/unit/tools/helpers/reasoning-summary-harness.ts`), on the unmodified code and on the three paths where the AI's
`operation` is the one the result carries, reproduces all three, plus one the issue does not name:

- **(a) AI text through the `operation` fallback: reproduced.** A candidate with no `reason` and an `operation` of 5,000
  characters puts all of it into `guidance` (5,061 characters) and into the `Dispatch blocked: ambiguous operation` log line
  (5,183 characters). A candidate whose `operation` is `Authorization: Bearer sk-live-… password=…` puts the token and the
  password, unmasked, into `guidance`, `operation.candidates`, `operationCandidates` and the log. The response still satisfies
  the output schema (the field is a string), so nothing fails: the text is simply shown.
- **(b) An output-schema failure: reproduced.** A candidate whose `confidence` is missing, a string or `null`, or whose
  `operation` is a number, an object, `null` or missing, makes the response fail `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`
  (`intent-resolution.ts:277-281` and `:289-293`), in both `operation.candidates` and `operationCandidates`
  (for example `operation.candidates.0.confidence: expected number, received undefined`). The MCP tool registers that
  schema as its `outputSchema` (`src/interfaces/mcp.ts:366`), so an MCP caller gets a protocol error instead of a result:
  the class of failure the comment above `validateAIResolvedResult` records as confirmed live for `warnings`. It also
  happens on a `refinementNeeded: true` answer, where the M4 block does not run. An object `operation` also prints
  `[object Object]` in `guidance` and carries its contents into the response and the log.
- **(c) A non-array `candidates`: reproduced, as an internal error.** A non-empty string (or an object with a numeric
  `length`) passes the M4 guard `operation?.candidates?.length` (`:4397`) and throws at `.map`. The handler's outer `catch`
  (`:4556-4562`) turns the whole resolution into `resolved: false` with one error,
  `INTERNAL_ERROR / UNEXPECTED_ERROR: Unexpected error: gatedResult.operation.candidates.map is not a function`, and an
  `Intent resolution failed` error log. A `null` entry in the list does the same (`Cannot read properties of null (reading
  'operation')`). An object or a number does not reach `.map` (no `length`) but fails the output schema (`expected array`).
- **(d) Not in the issue: an extra key on an entry.** A candidate `{ operation: 'createIntent', confidence: 0.5, note:
  '<credential>' }` returns `note`, unmasked, in `operation.candidates` and in the log line. `operationCandidates` does not
  carry it (the M4 block copies three keys). The response satisfies the schema, so this is silent too.

In every probe dispatch stayed withheld (`dispatch.ready: false`), and the audit write carried none of the text. The full table
is in `design.md`.

Whether the live model ever writes `operation.candidates` this way is not determinable here: the prompt asks for
`[{operation, confidence}]` (`prompts/intent-resolution.md:108`, `:147`) and its own example writes `"candidates": null`
(`:133`). The fix does not depend on it.

## What Changes

- **One shape check where the AI's JSON is cleaned, next to the #259 bound.** `validateAIResolvedResult` already bounds the
  candidates' `reason` once at ingress (`intent-resolution.ts:648-660`). That call becomes a call to a new helper,
  `sanitizeAiOperationCandidates` (`src/tools/operation-classifier.ts`), which checks the shape of each entry, then applies
  the existing `boundOperationCandidates` to what is kept. So one pass handles a candidate list, and every reader downstream
  (the response's `operation.candidates`, the M4 block's `operationCandidates`, its `guidance` join and its log line) sees
  the checked list.
- **The rule for an entry.** An entry is kept only if it is an object, its `operation` is one `isValidOperation` accepts (a
  catalogued operation, or the classifier's own `unknown` sentinel), and its `confidence` is a finite number. Any other entry
  is removed. A kept entry is rebuilt with only `operation`, `confidence` and `reason` (the `reason` is then bounded as #259
  does); an entry that has no other key is kept as the same object.
- **A non-empty list never becomes empty.** If the check removes every entry of a non-empty list, one service-written entry
  takes its place: `{ operation: 'unknown', confidence: 0, reason: 'competing operation not recognised' }`. Three readers
  decide on "is `operation.candidates` a non-empty array": the M4 block (ambiguous, dispatch withheld), `dispatchIntent`'s
  override refusal (`dispatch-intent.ts:344`, `:358-367`), and the reasoning summary's `overrideCanLiftDispatch`
  (`intent-reasoning-summary.ts:434-439`). Without the stand-in, an AI list of only invalid entries, which today holds the
  result as ambiguous and makes `dispatchIntent` refuse `override: true`, would stop doing both.
- **A `candidates` value that is not an array is treated as absent** (the key is removed). `dispatchIntent` and the reasoning
  summary already read it so (`Array.isArray`); the M4 block was the only reader that took a string for a non-empty list, and
  it threw. `null` is left as it is: the prompt's own example writes it, `wrapMcpResponse` already drops it, and every reader
  already treats it as absent.
- **Count-only log.** The existing info line `AI operation candidates bounded` (#259) carries the new counts too
  (`entriesInvalid`, `entriesTrimmed`, `notAList`, `standIn`), never an entry or its text, and is written only when something
  changed.
- **Behaviour change (no schema change).** A caller sees, in `operation.candidates`, `operationCandidates` and the ambiguity
  `guidance`, only catalogue operation names, numeric confidences and the three known keys, where it used to see whatever the
  AI wrote, a protocol error, or an internal error. An honest list (the prompt's shape) and every service-written candidate
  come back unchanged.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, the M4 block, the merge, `normalizeAIOperation`, or any
  dispatch decision, readiness or warning.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `operation-ambiguity-candidates`: adds the requirement that each entry of an AI-written `operation.candidates` is
  shape-checked before a caller or a log sees it, that a non-array list is absent, that a non-empty list stays non-empty, and
  that honest and service-written candidates are unchanged.

## Impact

- `src/tools/operation-classifier.ts`: the helper `sanitizeAiOperationCandidates` and its stand-in entry. `boundOperationCandidates`
  and `normalizeAIOperation` are unchanged.
- `src/tools/intent-resolution.ts`: the #259 block in `validateAIResolvedResult` (`:648-660`) and the import line (`:28`). No other
  region: not the M4 block, not the merge paths that carry the AI's top-level `guidance`.
- Tests: a new handler-level unit file `tests/unit/tools/intent-resolution-candidate-shape.test.ts`, a helper-level unit file
  `tests/unit/tools/operation-candidate-shape.test.ts`, a shared test helper
  `tests/unit/tools/helpers/operation-candidates-harness.ts` (the handler-call plumbing #259's test defined locally, moved so the
  two files do not duplicate it; #259's test now imports it, its cases unchanged), and one added phase in
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`).
- Docs: `docs/analysis/intent-resolution-pipeline.md`; changelog fragment
  `changelog.d/validate-ai-operation-candidates-in-resolve-intent.bugfix.md`.
- Callers: a client that read an AI-written candidate whose operation is not in the catalogue, whose confidence is not a number,
  or that carries extra keys, gets less (or the stand-in). Nothing in this repository reads candidate content beyond the M4
  block (`dispatch-intent.ts:344` and `:364`, `intent-reasoning-summary.ts:438` read only the count).
- Out of scope, still open (listed in the PR): the AI's top-level `operation.operation` is checked only for being a string
  (it can carry the same text into the response and the `Operation classified` log), and a missing top-level
  `operation.confidence` fails the output schema the same way (b) does, observed by the same probe; `candidates[].serviceType`
  (the domain list), `operation.reason`, `operation.target.*`; the AI's top-level `guidance` (#239 channel 2).
