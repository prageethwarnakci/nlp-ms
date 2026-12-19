## Why

Line numbers in this change are at `HEAD 3dcbfb70` (`main` after #262), before this change's own edit.

`resolveIntent` returns a top-level `guidance` string, which a calling agent or UI reads as the service's instruction. The
AI model writes one: the prompt asks for it on a refinement (`prompts/intent-resolution.md:44`, with example sentences at
`:58` and `:366`), and the AI's JSON is parsed with no shape check (`parseAIResponse`, `intent-resolution.ts:435`). Nothing
bounded the AI's `guidance`. Issue #239 lists it as channel 2 (its line numbers `:1734-1735` and `:1902-1903` are stale;
the same code is now at `:1992-1994` and `:2163-2165`). The other channels of #239 were closed by #250 (channels 1, 3, 4,
5) and #253 (channel 6); this is the last one. The issue's open owner decision is whether AI-written `guidance` should be
kept at all; that decision is not made here.

**Observed, on the unmodified code.** A handler-level probe through the real `handleResolveIntentTool` with a scripted AI
answer (the shared harness `tests/unit/tools/helpers/reasoning-summary-harness.ts`) put a 5,000-character and a
credential-looking (`Authorization: Bearer sk-live-... password=...`) `guidance` in the AI's answer. Both reached the
response's `guidance` in full and unmasked on every path that keeps the AI's result object: both paths resolved and agree
(the response is dispatch-ready, with a confirmation token, and still carries the AI's sentence), only the AI resolved,
neither resolved (with or without `refinementNeeded`), and the AI flagged domain ambiguity while the deterministic path
resolved. A `guidance` that is an object reached the response as an object, which fails the tool's output schema. A
multi-line one kept its line breaks. **No log line at any level carried it, and the audit row has no `guidance` column**
(`buildResolutionAuditData`, `:4187-4222`), so the response is the only sink. `design.md` has the table.

**A finding that "bound" does not fix.** In four places the service writes its own `guidance` only when the field is unset:
the ambiguous-operation guidance of the M4 block (`:4407-4409`), the proceed-or-re-send sentence for a rewritten query
(`intent-reasoning-summary.ts:448`), the deterministic path's domain-ambiguity guidance when the AI resolved confidently
(`:1992-1994`), and the deterministic path's refinement guidance when both paths failed (`:2163-2165`). An AI-written
`guidance` therefore suppresses the service's clarification there (each observed, with a control run without AI guidance).
A bounded sentence still does that. This change does not alter which guidance wins; it reports the hole for the owner
(design, "Residual").

## What Changes

- **Bound the AI's `guidance` once, where the AI's JSON is cleaned.** `validateAIResolvedResult`
  (`intent-resolution.ts:600`, called once at `:2705`), which already bounds the AI's warning and error text (#250) and
  candidate reasons (#259), gets one small block before its `if (!aiResult.resolved) return` (`:680`), so a resolved and an
  unresolved answer are both covered and every later reader (the merge, the M4 block, `applyInterpretedGuidance`, the
  response) sees the bounded value.
- **What "bound" means.** A string goes through `boundAiText(guidance, MAX_AI_TEXT_LENGTH)` (`src/core/safe-error-text.ts`):
  one line, best-effort credential masking, at most 500 characters including the `...(truncated)` marker. A `guidance` that
  is not a string (an object, a number, `null`, ...), or that is empty after the bound, is removed. A short, one-line
  sentence with nothing credential-shaped in it, which is every example the prompt gives, comes back identical, and the
  result object is not copied.
- **Count-only log at the bound.** When the bound changes or removes the value, one info line (`AI guidance bounded`)
  records what happened and the received type and length, never the text.
- **Guidance the service writes is not touched**: none of it passes through `validateAIResolvedResult`. Tests pin every
  service-written guidance sentence byte for byte.
- **Behaviour change (no schema change).** A caller sees an AI-written `guidance` of at most 500 characters on one line with
  credential shapes masked, where it used to see whatever the AI wrote; a non-string `guidance` no longer makes the response
  fail the output schema. Which guidance wins, every dispatch decision, readiness and token are unchanged.
- No change to the prompt, `RESOLVE_INTENT_TOOL_*_SCHEMA`, the REST paths, any warning, the merge, the M4 block or
  `applyInterpretedGuidance`.

## Capabilities

### New Capabilities
(none)

### Modified Capabilities
- `bounded-ai-text`: adds the requirement that the AI-written top-level `guidance` is bounded before a caller sees it, that a
  non-string or blank one is removed, and that guidance the service writes is unchanged. (The capability is introduced by
  the not-yet-archived change `bound-ai-text-in-resolve-intent`; this change adds one requirement to it.)

## Impact

- `src/tools/intent-resolution.ts`: one block of 19 lines in `validateAIResolvedResult`, between the warnings
  and errors sanitising (`:674-678`) and `if (!aiResult.resolved) return aiResult;` (`:680`). No import changes
  (`boundAiText` and `MAX_AI_TEXT_LENGTH` are already imported, `:26`). It does not touch the operation-candidates block
  (`:648-658`) or the M4 block (`:4397-4410`), which the parallel #265 work may edit, or `operation-classifier.ts`.
- Tests: a new handler-level unit file `tests/unit/tools/intent-resolution-ai-guidance-bound.test.ts` on the shared
  harness, and one added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` for the CI job `ai-stub`.
- Docs: `docs/analysis/intent-resolution-pipeline.md`; changelog fragment `changelog.d/bound-ai-guidance-in-resolve-intent.bugfix.md`.
- Callers: a client that relied on an AI-written `guidance` longer than 500 characters, on a second line, or on a
  non-string value gets less. Nothing in this repository reads `guidance` except the four "only when unset" checks above
  (`grep` over `src/`, `packages/`).
- Owner decision left open (issue #239): whether AI-written `guidance` is kept at all, and whether the service's guidance
  should win in the four places above. `design.md` D1 and the Residual section give the evidence and the follow-up options.
