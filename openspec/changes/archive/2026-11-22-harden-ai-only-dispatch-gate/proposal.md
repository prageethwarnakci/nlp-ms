## Why

A `resolveIntent` write resolved by the AI path alone is kept from
`dispatch.ready: true` only by accident. `isDispatchable`
(`src/tools/intent-resolution.ts:3798-3803`) never reads confidence; the
protection is `applyLocationGroundingWarning` (`:1918-1941`, called from the
exported `mergeAIandRegexResults`, `:1943-1956`), which adds
`LOCATION_NOT_GROUNDED` unless `entityConfidence.locationStatus === 'grounded'`
(`:1933-1934`) and returns early when `constraints.locationId` is empty
(`:1920`). Both inputs are controlled by the AI's JSON, not by code:

- an empty `locationId` is a legitimate flow-through value, produced when the AI
  echoes a literal placeholder (`:519-523`);
- a model-supplied `entityConfidence.locationStatus` survives into the merged
  result: the AI's reply is parsed without any object-shape validation
  (`parseAIResponse` extracts the JSON payload from the model's text, then
  `JSON.parse`s it), and neither `sanitizeResolutionErrors` nor
  `validateAIResolvedResult` touches `entityConfidence`, so the value reaches
  `applyLocationGroundingWarning`, which trusts it, although the prompts never
  ask for the field and only the regex path may legitimately set `grounded` (in
  `intentRegexResolution`, on an exact knowledge-base alias match; it reaches a
  merged result only in the both-succeeded branch, via
  `reconcileLocationFromRegex`).

An AI-only write with either input is therefore dispatch-ready and gets a
confirmation token. Neither has been observed (0 of 40 AI-only runs; the prompt
never mentions the field), but the typo-handling change (PR #156) made them
reachable more often: the old `< 0.95` prompt rule refused about 20% of typo'd
runs at random, and those now resolve. The change owner accepted that exposure
with a bounded follow-up due before anything lets an AI-only location be marked
grounded or alters empty-location flow-through (archived
`fix-ai-typo-confidence-gate` design, D6 and Risks). This is that follow-up.

## What Changes

- Add a deterministic backstop in `mergeAIandRegexResults`: when the merged
  result is `resolved: true`, an AI result existed, the deterministic path did
  **not** resolve (the AI-only branch, which already emits the informational
  `DETERMINISTIC_PATH_FAILED`, `:1744-1749`, and also the asymmetric-ambiguity
  return, which is already gated), the result is not exempt, and it carries no
  dispatch-gating warning yet, add a new dispatch-gating warning
  `AI_ONLY_UNCORROBORATED` (`VALIDATION_WARNING`, `httpStatus: 200`) and one
  structured log line. A result is exempt only when **both** its own operation
  class and the deterministic classification of the request (`classifyOperation`,
  `:3093`, carried on regex's failure results) are `read`/`destructive`; if the
  deterministic classification is absent the backstop fails closed. The decision
  uses only which merge branch produced the result and the deterministic
  classification, never an AI-supplied field (the AI-supplied operation class
  included, `:557-565`, `:3786`).
- Add `AI_ONLY_UNCORROBORATED` to `DISPATCH_GATING_WARNING_REASONS`
  (`:892-905`) and to the doc comment that lists the gating reasons (`:180-193`).
- Tighten the main spec: the requirement "A write resolved by the AI path alone
  with a non-empty location stays dispatch-gated" is renamed and rewritten as the
  universal form, with its accepted-risk exception paragraph removed.
- Tests first: bypass-protection tests in the existing tripwire file
  `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts` (whose
  header currently says not to add tests that rely on either bypass), run through
  `handleResolveIntentTool` and `handleDispatchIntentTool` with a stubbed AI,
  because the bypass inputs only arise from AI misbehaviour and cannot be forced
  from a live model; plus one assertion in the existing live-AI typo test that the
  ordinary result gains no new warning.
- **Behaviour change (not a schema change):** an AI-only write with an empty
  location, a model-supplied `grounded` status, or an AI-claimed `read`/
  `destructive` class on a request the deterministic classification treats as a
  write, previously dispatch-ready, now needs `override:true`. Nothing changes for
  both-paths-resolved results, regex-only results, read/destructive operations
  that the deterministic classification confirms, or the ordinary AI-only path
  (which already carries `LOCATION_NOT_GROUNDED` and stays byte-identical).
- No change to the prompt, the output schema, REST/MCP shapes, or
  `src/tools/dispatch-intent.ts`.

## Capabilities

### New Capabilities
(none — the invariant is the same subject as an existing requirement; a second
capability would split one behaviour across two specs)

### Modified Capabilities
- `ai-fuzzy-match-confidence-gate`: requirement "A write resolved by the AI path
  alone with a non-empty location stays dispatch-gated" becomes "A write
  resolved by the AI path alone stays dispatch-gated", covering every AI-only
  write regardless of any AI-supplied field.

## Impact

- `src/tools/intent-resolution.ts`: one small function or a few lines in the
  exported wrapper, one new member of `DISPATCH_GATING_WARNING_REASONS`, and
  updated comments. No other production file.
- Callers: AI-only writes with an empty location, a model-supplied `grounded`
  status, or an AI-claimed `read`/`destructive` class that the deterministic
  classification contradicts now return `dispatch.ready: false`, no confirmation
  token and an `AI_ONLY_UNCORROBORATED` warning until `override:true`.
- Tests: 16 unit tests stub `locationStatus: 'grounded'` (11 in
  `intent-resolution-merge.test.ts`, 2 in the tripwire file, 1 each in
  `intent-resolution.test.ts`, `intent-resolution-output-schema.test.ts` and
  `intent-resolution-corroboration.test.ts`); most are both-paths-resolved cases
  and unaffected, but each is audited for an AI-only result that expects
  dispatch-ready. `intent-resolution-merge.test.ts` also builds AI results with
  `locationId: ''`. Integration tests are audited for AI-only dispatch-ready
  expectations and for reads of `result.confidence` / `errors[0].reason`
  (the lesson from PR #156).
- Docs: the user guide was updated in #158 (commit `0217f685`) and describes only
  the ordinary AI-only case, which this change leaves unchanged, so this change
  does not edit it.
- Out of scope: fuzzy location grounding, lenient parsing of malformed AI
  errors, any prompt change.
