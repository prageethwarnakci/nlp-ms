## Why

Line numbers are at `main` `c6ca6fd0`, before this change's edit. `src/tools/intent-resolution.ts` unless another file is named.

PRD #222 gave `resolveIntent` the reasoning summary: `reasoning`, `interpretedQuery`, `originalQuery`,
`interpretedQueryVerified` and the non-gating `DETERMINISTIC_PATH_PARTIAL` warning. Its design recorded two later phases as
non-goals: tri-state verification and structured-output verification of the AI's reading
(`openspec/changes/archive/2026-11-29-warn-partial-deterministic-and-show-original-query/design.md`, "Non-Goals"). GitHub issue
#236 is that phase, and its last comment ("Definitions", 2026-12-04) defines it:

1. **Structured-output verification, per field.** The service compares the AI's structured reading with the deterministic
   path's, field by field (operation, service type, location, specification), and returns an additive `verification` object.
2. **Tri-state.** Each field is `verified` (the deterministic path resolved the same value), `contradicted` (it resolved a
   different value) or `unverified` (it has no value for the field).
3. **An overall state**: `contradicted` if any field is; `verified` only if every field the result uses is; otherwise
   `unverified`.
4. **The service computes it**, after the merge and before the response is built; an AI-written key of that name is removed.
   With no AI, every field is `verified` against itself or the object is omitted (this design decides which); when the AI
   path failed, the same rule applies.
5. **No gating.** The states never change `dispatch.ready`.
6. **The contract change is explicit**: `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` gains the optional field, and the reasoning
   summary shows the states.

What a caller cannot see today, reproduced through `handleResolveIntentTool` (`design.md`, "Reproduction"): when both paths
resolve and agree on the operation, nothing compares the AI's specification or service type with the deterministic one. The
merge compares the operation (`:2692`), the location (`reconcileLocationFromRegex`, `:997`), targets, preferences and three
constraints (`serviceClass`, `priority`, `redundancyRequired`: `CONSTRAINTS_COMPARED_FIELDS`, used at `:1448`), never
`constraints.serviceType` or `specification.specId`. An AI answer with a different specification, or a different service type,
comes back `dispatch.ready: true` with a confirmation token and no warning. `reasoning` describes the deterministic path alone,
and `interpretedQueryVerified` exists only when the AI wrote a rewrite.

## What Changes

- New optional, additive response field `verification`:
  `{ overall, operation, serviceType, location, specification }`, each one of `verified`, `contradicted`, `unverified`.
- Computed by the service in one step after the merge, `buildVerification` in `src/tools/intent-reasoning-summary.ts`, called
  from `applyReasoningFields` beside `reasoning`, from the returned result and the snapshot of the deterministic result for the
  query as received. The snapshot gains the deterministic service type, specification id and grounded location id.
- Present only when the result is resolved, carries `reasoning` and the AI path resolved (`reasoning.semanticAi: SUCCESS`).
  **Omitted with no AI and when the AI path failed** (the decision issue #236 left to this design: D5), and for every result with
  no `reasoning`.
- An AI-written `verification` key is removed at ingress, by the same strip that removes the other service-owned keys
  (`stripAiServiceFields`, run by `validateAIResolvedResult`).
- `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` gains `verification` as an optional object with five enum fields. **This is an explicit,
  additive MCP output-schema change.**
- The "Reasoning summary recorded" log line carries the states (no values).
- Not changed: `dispatch.ready`, the confirmation token, every warning and error, `guidance`, `reasoning`,
  `interpretedQuery`, `originalQuery`, `interpretedQueryVerified` (same meaning), `requestBody`, the audit row, every REST path,
  the AI prompt, and every MCP input schema.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`: three requirements added. The result carries a per-field verification of the AI's reading;
  the verification is the service's and an AI-written value never reaches the result; the verification never changes what is
  gated.

## Impact

- Code: `src/tools/intent-reasoning-summary.ts` (the states, `buildVerification`, the snapshot's three values, the strip, the
  log line); `src/tools/intent-resolution.ts` (one optional property on `IntentResolutionResult` and one optional field in
  `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, after `reasoning`).
- Contract: `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` gains `verification` (optional). `dispatchIntent`'s `resolveResult` input is built
  from that schema with `.partial().passthrough()` (`src/tools/dispatch-intent.ts:81-84`), so a round-tripped result is accepted;
  a `verification` value outside the enums is now rejected there, as a malformed `reasoning` already is (design D8).
- Tests: new `tests/unit/tools/intent-resolution-verification.test.ts`; one new phase in
  `tests/integration/tools/ai-stub-resolve-intent.test.ts` (owned by #236 this round).
- Docs: `docs/nlp-natural-language-guide.md` (the field and what not to read into it),
  `docs/analysis/intent-resolution-pipeline.md` (the step and the field map).
- Behaviour a caller can see: a new optional field on resolved results whose AI path resolved. Nothing else changes, including
  for a result whose `verification.overall` is `contradicted`: it is dispatch-ready exactly when it was before.
