## Why

Line numbers in this change are at `HEAD 6a49a58c`, before this change's own edit (which moves the lines of
`src/tools/intent-reasoning-summary.ts` after `:179` down by 9).

`resolveIntent` has a top-level result field, `operationCandidates`, that the service writes itself: it is
the list of competing operations a caller may choose between when the operation is ambiguous. The service
writes it in one place only, the M4 block of `handleResolveIntentTool`
(`src/tools/intent-resolution.ts:4324-4337`), and only when `refinementNeeded` is falsy and the resolved
operation carries `candidates`.

The AI's raw JSON is the result object on AI-resolved paths: the merge returns it and mutates it, or
copies it with `{ ...aiResult }`. So any top-level key the AI writes rides along unless something removes
it. `stripAiServiceFields` (`src/tools/intent-reasoning-summary.ts:199-207`) removed `interpretedQuery`,
`originalQuery`, `interpretedQueryVerified`, `reasoning` and the service-owned warnings. It did not remove
`operationCandidates`. Issue #239 (channel 6) recorded that as undetermined: "Whether the AI's own value
survives the merge into the response is not determined", and that it "may relate to" the unexplained
intermittent `intent-resolution-6` CI failure noted in
`openspec/changes/archive/2026-11-24-state-dispatch-withheld-in-gating-warnings/tasks.md:100`.

**It is determined now, and it does survive.** A handler-level test through the real handler, the real
provider code and the real AI SDK, against the scripted AI provider stub of PR #248 (issue #241), shows an
AI-written top-level `operationCandidates` in the response on every merge branch that carries the AI's
object: the AI and the deterministic path agree, both paths ambiguous (the hard block), and only the
deterministic path ambiguous with the AI the confident side. A value of the wrong shape (a string, an
object, entries without a `confidence`) reaches the response too, where it violates the tool's own output
schema (`operationCandidates` is `z.array(z.object({ operation: z.string(), reason, confidence:
z.number() }))`, `intent-resolution.ts:289-293`). The prompt never asks the AI for this field
(`prompts/intent-resolution.md` mentions `candidates` inside `operation`, lines 106-108 and 147, and never a
top-level `operationCandidates`), so any such write is unprompted. `design.md` records the evidence and
what it does and does not say about the `intent-resolution-6` failure.

Why it matters: a caller reads `operationCandidates` as "the service found these operations competing", and
reads `ambiguous` and `dispatch` beside it. An AI-written list can appear on a response where the service
found no operation ambiguity at all, or on the hard-block response where the contract says the service
deliberately attaches none (`openspec/specs/operation-ambiguity-candidates/spec.md`, scenario "Hard-refinement
path suppresses operationCandidates"). It is text and operation names a UI or an agent may show or act on,
presented as the service's own.

## What Changes

- `stripAiServiceFields` also deletes a top-level `operationCandidates`: one line, with the comment and
  JSDoc that say why. The function already runs on the AI's JSON before the merge
  (`validateAIResolvedResult`, `intent-resolution.ts:623`, so every merge branch is covered) and again on the
  final result (`applyReasoningFields`, `intent-reasoning-summary.ts:463` and `:502`). Both runs happen before
  the M4 block writes the service's own value (`applyReasoningFields` is called at `intent-resolution.ts:4289`,
  M4 assigns at `:4329`), so the service's value is never what gets deleted. A handler-level test pins that
  ordering.
- The field becomes service-owned: the only value a caller ever sees is the one the M4 block builds from
  `operation.candidates`. There is nothing of the AI's top-level value that "must stay", so nothing is
  bounded or validated: it is dropped, not repaired (`design.md` D1).
- **Behaviour change (no schema change).** A response never carries an AI-written top-level
  `operationCandidates`. Every response the service itself would have given is unchanged, including the
  populated list for an ambiguous operation.
- No change to `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, the M4 block, the merge, any dispatch decision, or
  `guidance`.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `operation-ambiguity-candidates`: adds the requirement that the service alone writes
  `operationCandidates`, so a value the AI wrote at the top level of its answer is never in a response, on any
  merge path, and a malformed one can no longer break the output schema.

## Impact

- `src/tools/intent-reasoning-summary.ts`: one `delete` and a reworded JSDoc on `stripAiServiceFields`.
  Nothing in `src/tools/intent-resolution.ts` changes, which keeps this change clear of the parallel work on
  that file (issue #240).
- Tests: a new unit file, `tests/unit/tools/intent-resolution-operation-candidates-strip.test.ts`, handler-level
  through the real stub; one added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` for the
  `ai-stub` CI job. No existing assertion changes.
- Docs: `docs/analysis/intent-resolution-pipeline.md` (the strip now removes five keys; the open-channels sentence
  no longer lists `operationCandidates`); changelog fragment
  `changelog.d/strip-ai-operation-candidates-in-resolve-intent.bugfix.md`.
- Callers: a client that read an AI-written `operationCandidates` from a response where the service itself
  attached none no longer gets one. Nothing in this repository reads the field from a response
  (`tests/integration/tools/intent-resolution-6.test.ts` reads it only in the two branches that this change
  keeps correct).
- Out of scope, and still open: channel 2 of #239 (whether AI-written top-level `guidance` should be kept at all
  is an owner decision, and nothing here changes it); the structured AI values the service copies into its own
  fields (`candidates[]`, `operation.*`, including the `reason` text inside the service-built
  `operationCandidates`, see `design.md` D4).
