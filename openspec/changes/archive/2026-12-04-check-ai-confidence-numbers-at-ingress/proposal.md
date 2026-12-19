## Why

Line numbers in this change are at `HEAD b2f5d3c0` (`main` after #308), before this change's own edit.

GitHub issue #313. `validateAIResolvedResult` (`src/tools/intent-resolution.ts:629`) checks most of what the AI writes before
any path reads it: the operation object (#271, #275), its candidates, capped at 8 (#265, #257), the guidance (#267, #270) and
the top-level domain `candidates` (#303, `:752-762`). Three gaps remain.

1. **The AI's own confidence numbers are not checked.** Nothing checks the top-level `confidence` or the three
   `entityConfidence` numbers (`location`, `serviceType`, `spec`). `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:284`) requires all
   three entity numbers whenever the object is present (`:340-345`), and its `z.number()` rejects what JSON writes for a
   non-finite number. Reproduced through the real handler (`design.md`, "Observed"):
   - On the agree path, `entityConfidence.spec: "high"` makes the response fail the schema beside `dispatch.ready: true`;
     so does a read with the same value.
   - On the AI-only, both-failed, hard-block and AI-resolved divergence paths, a missing entity field, a string field,
     `1e999` or a non-object `entityConfidence` fails the schema; on the two unresolved paths a top-level `confidence` of
     `1e999` or a string fails it too.
   - `-0.2` and `1.5` are returned as written, as the top-level number and as entity numbers.
   - An `entityConfidence` that is a string, a number or a boolean makes the agree path throw
     (`reconcileLocationFromRegex` writes `locationStatus` onto it, `:1004-1008`): the caller gets `UNEXPECTED_ERROR`.
2. **The AI's domain `candidates` list has no size limit** (`checkAiDomainCandidates`, `:2143`). A list of 50 complete
   entries is returned whole on every path. Operation candidates are capped at `MAX_OPERATION_CANDIDATES = 8`
   (`src/tools/operation-classifier.ts:381`).
3. **A comment says a patch runs on both ambiguity merges; it can run on one.** `completeDomainCandidates` (`:2073-2082`)
   patches through `deterministicCandidateConfidence` (`:2061-2064`), which returns a number only when the deterministic path
   resolved. On the hard block it never resolved, so the patch never applies there.

## What Changes

- **The confidence numbers are checked once, at ingress.** `validateAIResolvedResult` checks the AI's top-level `confidence`
  and `entityConfidence` before its `resolved` return, next to #303's check. One range for every AI confidence: a finite
  number from 0 to 1 (#303's predicate, now shared). A number is never clamped. One rule per field (design D3, D4):
  - top-level `confidence`: a broken value is removed (the schema allows absence). On a resolved answer with entity numbers
    the service already recomputes it from them (`:2965-2970`), which is the service's own value;
  - `entityConfidence` that is not an object: removed;
  - each entity number: a valid one is kept as written. A broken one takes the deterministic path's number for the same
    entity, when the deterministic path resolved the same value (the same `locationId`, service type or `specId`). If any
    number is still missing, the whole object is removed: the schema requires all three, and no number is invented.
- **The domain candidate list is capped** at `MAX_AI_DOMAIN_CANDIDATES = 8`, after the entry check, so valid entries behind
  invalid ones are kept (as #257/#265 do for operation candidates). This is a separate constant with the same value (design D5).
- **The patch's comments say where it applies:** on the divergence where the deterministic path resolved, never on the hard
  block. The call stays (design D6).
- **Logs: types only.** One info line, `AI confidence numbers checked`, when the number check changes anything; the
  candidates line gains `entriesDropped`.
- Unchanged: every honest answer (same object, same numbers, no log line); the schemas; the REST paths; every warning code.
  No dispatch decision becomes looser. Where a broken number now has no deterministic replacement, a create both paths
  resolved loses its `entityConfidence` and so its grounding status, and stays held by `LOCATION_NOT_GROUNDED` (design D4).

## Capabilities

### New Capabilities
- `ai-confidence-numbers`: the AI's top-level and entity confidence numbers are checked once before any path reads them.

### Modified Capabilities
- `operation-ambiguity-candidates`: the requirement "The domain candidates the AI wrote are checked once before any path
  reads them" adds the cap, and its repair scenario now names the divergence merge, the one ambiguity merge where it can apply.

## Impact

- `src/tools/intent-resolution.ts`: `validateAIResolvedResult` gets one step before its `resolved` return. Next to #303's
  helpers, `isCandidateConfidence` is renamed `isConfidenceInRange` and shared, and `checkAiConfidenceNumbers`,
  `checkAiEntityConfidence` and `deterministicEntityConfidence` are new. `checkAiDomainCandidates` gets the cap, and two doc
  comments are corrected. No other function changes, and nothing after the `resolved` return changes (#314's region).
- Tests: a new unit file, `tests/unit/tools/intent-resolution-confidence-numbers-ingress.test.ts`, through the real handler.
  The answer-path tables of #303's test file move to a shared helper (`tests/unit/tools/helpers/ai-answer-paths.ts`) that both
  files import. Two exact log assertions in #303's file gain `entriesDropped: 0`. No new phase in
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` (design D8).
- Docs: one paragraph in `docs/analysis/intent-resolution-pipeline.md`, after #303's. Changelog fragment
  `changelog.d/check-ai-confidence-numbers-at-ingress.bugfix.md`.
- Callers: a broken AI number no longer makes the MCP response fail its schema or the agree path throw; an out-of-range
  number is no longer returned; at most 8 AI domain candidates are returned.
