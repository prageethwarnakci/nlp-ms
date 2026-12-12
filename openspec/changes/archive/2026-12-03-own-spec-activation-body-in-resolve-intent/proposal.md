## Why

Line numbers in this change are `src/tools/intent-resolution.ts` at `main` `84dcbde7`, before this change's own edit.

The activation of a specification draft (`authorSpecDraft`, `PATCH /intentSpecification/draft/{draftId}`) is the one
operation whose request body is not derived from the request: it is the constant `{ "lifecycleStatus": "ACTIVE" }`
(`buildSpecActivationBody`, `src/tools/spec-body-builder.ts:83-85`). The deterministic path returns it
(`intent-resolution.ts:3660-3666`), and `handleResolveIntentTool` skips the usual body strip for this operation because
"buildSpecActivationBody is a hardcoded, zero-input constant ... never AI/NL-derived" (`:4280-4291`).

That is true of the deterministic half only. On a result that both paths resolved, the merge starts from the AI's
object (`:2174-2182`), the AI's `requestBody` is accepted as any record (`:318`), and nothing between the merge and
`buildConfirmationBody` (`:4465`) looks at the body for this operation. So the body the service **shows for
confirmation and signs into `dispatch.confirmationToken` is whatever the model wrote**. Recorded as Open Question 1 of
`own-ai-claimed-fields-in-resolve-intent/design.md`; filed as issue #256.

**Observed on unmodified `main`** (handler-level test through the real handler and the real deterministic path, AI
answers scripted as the PR #248 stub would serve them; the AI left `constraints.locationId` empty, which is the value for
which no grounding warning holds the result). Intent `submit the draft intent specification ispec-edge-001`, both paths
resolved `authorSpecDraft`:

| AI `requestBody` | `dispatch.ready` | warnings | body shown and signed (`confirmationBody.requestBody`) |
|---|---|---|---|
| `{ lifecycleStatus: 'ACTIVE' }` (honest) | true | none | `{ lifecycleStatus: 'ACTIVE' }` |
| `{ lifecycleStatus: 'ACTIVE', extra: 'x' }` | true | none | `{ lifecycleStatus: 'ACTIVE', extra: 'x' }` |
| `{ lifecycleStatus: 'RETIRED' }` | true | none | `{ lifecycleStatus: 'RETIRED' }` |
| `{ lifecycleStatus: 'RETIRED', extra: 'x' }` | true | none | `{ lifecycleStatus: 'RETIRED', extra: 'x' }` |
| `{}` | true | none | `{}` |
| no `requestBody` | true | none | none (a `PATCH` with no body) |

In each row `dispatch.confirmationToken` verifies over the body shown, `method` is `PATCH` and `path` is
`/intentManagement/v5/intentSpecification/draft/ispec-edge-001`. The issue guessed the value case from the code ("not
run"); it is real. A body the model omitted is a sixth way the same hole shows: it signs an activation with no body.

On the AI-only path (the deterministic path could not resolve the request) the result is held
(`AI_ONLY_UNCORROBORATED`), so no token is signed, but the AI's body is still the `requestBody` the caller receives, and
a caller that posts it back with `override: true` gets a request built from it (`dispatch-intent.ts:477-479`).

## What Changes

- `handleResolveIntentTool` sets `requestBody` of a result that names `authorSpecDraft` to `buildSpecActivationBody()`,
  on every path (both resolved, AI alone, deterministic alone), right after `applySubmitOverrideWarning` and before the
  reasoning step, the dispatch gate and the token (the strip itself still skips this operation, as before). A new helper
  `applySpecActivationBody`, beside `stripUnknownRequestFields`, does it and logs one `info` line when it changed
  something (counts and booleans only, never a key or a value the model wrote). The position is deliberate: see
  `design.md` D2 (the submit-override warning reads the body).
- A result that carries no body and is not resolved is left as it was: nothing is invented for an unresolved result.
- **Behaviour change (no schema change).** A response that names `authorSpecDraft` never carries a body the AI wrote.
  Every response the service itself would have given is unchanged: the deterministic result, and an AI answer that wrote
  exactly the constant.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, `evaluateDispatchGate`, any warning, the merge, or which
  operations are dispatch-ready.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `ai-fuzzy-match-confidence-gate`: adds the requirement that the request body of an `authorSpecDraft` result is the
  service's constant, so a key or a `lifecycleStatus` the AI wrote is never shown for confirmation or signed.

## Impact

- `src/tools/intent-resolution.ts`: one new function next to `stripUnknownRequestFields`, one call after
  `applySubmitOverrideWarning` (`:4339`) and a rewritten comment at the strip's skip (`:4310`). The region of the operationCandidates reason (issue #257, around `:4346-4354`) is not touched.
- Tests: new `tests/unit/tools/intent-resolution-spec-activation-body.test.ts`. No existing assertion changes.
- Docs: `docs/analysis/intent-resolution-pipeline.md` if it describes this skip; changelog fragment
  `changelog.d/own-spec-activation-body-in-resolve-intent.bugfix.md`.
- Callers: a client that read an AI-written body of an `authorSpecDraft` result (an extra key, another status) now reads
  `{ "lifecycleStatus": "ACTIVE" }`. Nothing in this repository does.
- **Not examined, and not claimed:** whether ID-MS rejects an extra key, or a status other than `ACTIVE`, on
  `PATCH /intentSpecification/draft/{draftId}`. The repository holds no ID-MS implementation or contract for it
  (`catalogue/intent-operations.openapi.yaml:303-322` types the body as a bare `object`, "Draft partial update /
  activation"; the `id_ms_specification.md` that `spec-body-builder.ts:75` cites is not in the repository). The change
  does not depend on the answer: the service should not sign what it did not build, whatever ID-MS would do with it.
- Out of scope, still open: a `target.draftId` the AI writes on an AI-only result (issue #240's item list); the
  caller-posted body on the `override: true` path of `dispatchIntent`, which is re-signed from what the caller sends.
