## Why

`resolveIntent` emits a `VALIDATION_WARNING` with reason `REGEX_PATH_FAILED`
when the AI path resolved an intent but the other path failed. That other
path is the deterministic path (alias/spec matching against the knowledge
base), not "a regex" as such — its sibling warning `AI_PATH_FAILED` already
describes it as "the deterministic regex path" in its own message. The
reason code is the odd one out and leaks an implementation detail into the
public response contract. `DETERMINISTIC_PATH_FAILED` names what the path
actually is and pairs naturally with `AI_PATH_FAILED`.

## What Changes

- **BREAKING**: the `warnings[].reason` value `REGEX_PATH_FAILED` is renamed
  to `DETERMINISTIC_PATH_FAILED`. Hard rename — the old value is not emitted
  alongside the new one, and no alias is kept.
- The warning's `message` changes from
  `Regex resolution failed (<reason>); this result is from the AI path only.`
  to
  `Deterministic resolution failed (<reason>); this result is from the AI path only.`
- No behaviour change otherwise: the warning is still emitted only when AI
  resolved and the deterministic path failed, it is still non-gating (does
  not block dispatch), and it is still joined by the same targets/constraints
  backfill in that branch.
- `AI_PATH_FAILED` is unchanged.
- Update the places that assert or document the old reason: unit and
  integration tests, the two main OpenSpec specs that name it, the source
  comment listing non-gating single-path warnings, and the KB docs in the
  `examples/knowledgebase/im` submodule.
- Archived OpenSpec changes and `prds/done/` are historical records and are
  left untouched.

## Capabilities

### New Capabilities
<!-- None. -->

### Modified Capabilities
- `ai-only-resolution-defaults-backfill`: the "Backfill does not introduce a
  new warning" requirement names the existing warning that the AI-only
  branch emits by its old reason. It is replaced by an equivalent requirement
  naming `DETERMINISTIC_PATH_FAILED` (REMOVED + ADDED, because a scenario
  title containing the old reason cannot be renamed through MODIFIED).
  Also gains an ADDED requirement stating the warning's reason and message,
  which no spec states today (the old name only appears in passing inside
  other requirements), so the rename has an explicit, testable contract.
- `fixed-connectivity-domain-test-coverage`: the "bare-alias
  fixed-connectivity intent resolves as fully grounded" requirement lists
  the warning reasons that must be absent; `REGEX_PATH_FAILED` becomes
  `DETERMINISTIC_PATH_FAILED`.

## Impact

- **Code**: `src/tools/intent-resolution.ts` — the `pushWarning` call in the
  "only AI succeeded" branch (reason + message) and the comment above
  `RESOLUTION_ERROR_SCHEMA` that lists non-gating single-path warnings.
- **API contract**: REST `POST /api/v1/nlp/resolutions` and the MCP
  `resolveIntent` tool return the new reason value in `warnings[]`. The tool
  input/output schemas are otherwise unchanged. Any external consumer that
  matches on the string `REGEX_PATH_FAILED` must switch to
  `DETERMINISTIC_PATH_FAILED`.
- **Tests**: `tests/unit/tools/intent-resolution-merge.test.ts`,
  `tests/integration/tools/intent-resolution-1.test.ts`.
- **Docs**: KB docs in the `examples/knowledgebase/im` submodule
  (`api-reference/01-endpoints.md`, `architecture/nlp_ms_solution_brief.md`)
  — separate repo, needs its own commit and a submodule-pointer bump.
- **Release notes**: changelog fragment of type `breaking`.
