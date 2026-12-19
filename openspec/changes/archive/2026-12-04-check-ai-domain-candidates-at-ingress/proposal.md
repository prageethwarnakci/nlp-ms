## Why

Line numbers in this change are at `HEAD f79cf061` (`main` after #294), before this change's own edit.

GitHub issue #303. The AI may write a top-level `candidates` list (the competing domains of an ambiguous request,
`prompts/intent-resolution.md:48-56`). Nothing checks it on the way in: `validateAIResolvedResult`
(`src/tools/intent-resolution.ts:613`) cleans `operation.candidates` (`:671-688`) but not the top-level list. #294 (PR #300)
made the two ambiguity merges keep only complete entries (`completeDomainCandidates`, `:1999`), but every other path returns
the AI's list as written: both paths agree (`:2425`, `:2451`), only the AI resolved (`:2296`), both failed (`:2271`).

Reproduced through the real handler (`design.md`, "Observed"):

- On those three paths an incomplete entry, a `null` entry or a list that is not an array reaches the response, and the
  response fails `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:268`), which the MCP tool registers as its output schema
  (`src/interfaces/mcp.ts:216-230`). So an MCP caller gets a protocol error instead of the resolution. On the agree path that
  happens beside `dispatch.ready: true`.
- A `confidence` of `1e999` (JSON for Infinity) fails the schema on every path, the two ambiguity merges included: #294's
  completeness test checks `typeof === 'number'` only (`:1981-1988`), and JSON writes Infinity as `null`.
- `-0.2` and `1.5` pass the schema (`confidence` is `z.number()` with no bounds, `:276`) and are returned on every path,
  although the type (`:131`) and the prompt describe a 0-1 number.
- Nothing throws today. `NaN` cannot reach the handler: the AI's answer is parsed with `JSON.parse` (`:448-470`), and a `NaN`
  in it is a parse failure.

## What Changes

- **One check at ingress.** `validateAIResolvedResult` checks the AI's top-level `candidates` once, before the `resolved`
  return (`:729`), so every path (resolved, ambiguous, failed) sees a clean list:
  - a value that is not an array is removed; an entry that is not an object is dropped;
  - an entry is kept only when `domainKey`, `serviceType` and `matchedAlias` are non-empty strings and `confidence` is a
    finite number in [0, 1]; a kept entry carries only those four keys;
  - text is bounded as #250 bounds it: `domainKey` and `serviceType` are identifiers, cut to `MAX_AI_IDENTIFIER_LENGTH` (64)
    by length alone; `matchedAlias` is text, bounded with `boundAiText` to `MAX_AI_TEXT_LENGTH` (500);
  - a list with no entry left (or an empty one) becomes no `candidates` key.
- **One definition of a complete candidate.** #294's `isCompleteDomainCandidate` is the predicate for both the ingress check
  and the merges, now requiring a finite confidence in [0, 1].
- **The deterministic-confidence patch keeps completing a candidate.** #294's merges replace the confidence of the candidate
  for the service type the deterministic path resolved, before dropping incomplete entries, so a candidate whose only gap is
  its confidence is kept. The ingress check now does that repair itself, with the same rule, before it decides; the merges
  keep their patch unchanged. Design D3.
- **Logs: types and counts only.** One info line, `AI domain candidates checked`, when the check changed anything. #294's
  merge line `Domain candidates incomplete` keeps firing as before when the kept side's AI list had no complete entry
  (design D6).
- Unchanged: a list in the prompt's shape (same array, same objects, no log line); every result that carries no AI list;
  every dispatch decision (no gate reads the top-level `candidates`); the schemas; the REST paths; every warning.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `operation-ambiguity-candidates`: adds the requirement "The domain candidates the AI wrote are checked once before any path
  reads them". (The not-yet-archived changes `keep-ambiguity-candidates-and-explanation`,
  `validate-ai-operation-candidates-in-resolve-intent`, `strip-ai-operation-candidates-in-resolve-intent` and
  `bound-ai-candidate-reasons-in-resolve-intent` add other requirements to this capability; none is the same requirement.)

## Impact

- `src/tools/intent-resolution.ts`: `validateAIResolvedResult` (one new step, and an optional fourth parameter, the
  deterministic result, passed by its one caller, `doIntentResolution` `:2798`); #294's helpers beside
  `formatContestedServices` (`isCompleteDomainCandidate`, `completeDomainCandidates`, `domainCandidatesForAmbiguity`) and a
  new `checkAiDomainCandidates` beside them. No other function.
- Tests: a new unit file, `tests/unit/tools/intent-resolution-domain-candidates-ingress.test.ts`, through the real handler on
  the shared scripted-AI harness, extended with one export (`nlpMsAnsweringText`, an AI answer as raw text, needed for
  `1e999`). No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D7).
- Docs: `docs/analysis/intent-resolution-pipeline.md` (one paragraph after #294's); changelog fragment
  `changelog.d/check-ai-domain-candidates-at-ingress.bugfix.md`.
- Callers: a malformed AI list no longer makes the MCP response fail its schema; an out-of-range confidence is no longer
  returned; an AI-written `candidates: []` is now returned as no key (`candidates?.length` reads the same).
