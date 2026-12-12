## Why

`resolveIntent` resolves the same typo'd intent inconsistently on the AI path.
On the dev pod (`AI_PROVIDER=copilot`, `AI_MODEL=gpt-6-luna`), thirty
sequential AI-only runs of `lonch laodbanse in Sydni DC` gave **24 resolved /
6 failed** with identical prompt and input. Every failure scored
`entityConfidence` `0.85 / 0.85 / 1.0`, correctly identified
`AU-NSW-SYD-DC-001`, `load-balancing` and `ispec-lb-001`, and then refused
under the prompt's own `< 0.95 → CONFIDENCE_TOO_LOW` rule
(`prompts/intent-resolution.md:276`). That rule contradicts the same prompt's
typo-handling instructions (`:219-243`), its "fuzzy = 0.85, flows through"
location rules (`:250`, `:253`) and its own `On Unknown Location (flows
through)` example, which resolves at confidence 0.85 (`:315`). Because the
AI's judgement is sampled, whether a typo'd intent resolves is effectively a
coin flip.

A second defect hides the real failure reason. The prompt tells the AI to emit
`CONFIDENCE_TOO_LOW` but never shows its shape (the only error example is
`LOCATION_NOT_PROVIDED`, `:307-313`), so the AI improvises. Every failed run
produced a malformed entry, rejected by `isWellFormedResolutionError`
(`src/tools/intent-resolution.ts:433-441`, requires `code`, `reason`,
`message` strings and a numeric `httpStatus`) and dropped by
`sanitizeResolutionErrors` (`:451-470`). The caller then sees regex's unrelated
`SPEC_NOT_FOUND` instead of the AI's actual reason.

Relaxing the first rule does not change dispatch readiness on the ordinary
path. The dispatch gate (`isDispatchable`,
`src/tools/intent-resolution.ts:3798-3803`) never looks at confidence, but a
write operation resolved by the AI path alone with a non-empty location already
carries `LOCATION_NOT_GROUNDED` and is not dispatch-ready: only the regex path
ever marks a location `grounded` (`:3274`), and an existing unit test pins this
(`tests/unit/tools/intent-resolution-merge.test.ts:904`). Where regex also
resolved, the service is corroborated. The design review first raised this as a
gap (CR-001) on the opposite premise; writing the gate tests showed the premise
was wrong for the ordinary path, and the change was re-scoped (see `design.md`
D6).

Two pre-existing bypasses are not closed by this change: an AI result with an
empty `locationId`, and an AI result that itself supplies `locationStatus:
'grounded'`. Under either, the location gate adds no warning and the result can
be dispatch-ready. **This change can newly widen dispatch readiness under those
two conditions.** The old `< 0.95` rule was not a reliable guard: it refused a
typo'd intent only when the AI happened to score it 0.85, about 20% of typo'd
runs (6 of 30). After this change those runs resolve instead, so a bypassing
fuzzy result that was sometimes refused is now always resolved and can be
dispatch-ready. Neither bypass occurred in 40 AI-only runs, and the prompt never
mentions the status field, so the incremental exposure needs the AI to misbehave
in a way not yet observed. The change owner has explicitly accepted this exact
exposure, with a bounded follow-up (`design.md` D6 and Risks; review findings
CR-001 and CR-004).

## What Changes

- **Confidence gate (prompt):** in `prompts/intent-resolution.md`, change the
  `Confidence Scoring` rule (`:276`) so that a fuzzy match (0.85) on location
  or service type resolves when the intended entity is unambiguous.
  `CONFIDENCE_TOO_LOW` is reserved for an entity that is not found (0.0), a
  genuinely ambiguous match, or an incomplete specification identity (spec
  below 1.0). This matches the existing flow-through rules (`:250`, `:253`) and
  the code's behaviour for the regex path (`src/tools/intent-resolution.ts:3459-3464`).
- **Typo-corrected warning (prompt):** when the AI resolves by correcting a
  misspelling, it emits a non-gating `VALIDATION_WARNING` (reason
  `INPUT_TYPO_CORRECTED`, `httpStatus: 200`) instead of failing.
- **Error shape (prompt):** add the canonical `CONFIDENCE_TOO_LOW` failure
  example and an explicit shape rule for `errors[]` and `warnings[]`
  (`{ code, reason, message, httpStatus }`, `code: "VALIDATION_FAILED"` for
  errors, `"VALIDATION_WARNING"` for warnings) so well-formed entries are not
  dropped and the real reason is not masked.
- **Tests (written first):** deterministic unit tests for the prompt contract,
  the sanitizer and the both-failed merge; tripwire tests that pin the existing
  protection (an AI-only typo'd result stays `dispatch.ready: false`, and an
  `override:true` dispatch is still accepted); and a tightened integration test
  for typo'd, no-service and ambiguous intents. See `design.md` for the test
  strategy.
- No change under `src/`, to REST/MCP schemas, or to the provider, model or
  sampling configuration.

## Capabilities

### New Capabilities
- `ai-fuzzy-match-confidence-gate`: the AI resolution prompt resolves
  unambiguous fuzzy (typo'd) entities instead of failing at `< 0.95`, keeps
  refusal for not-found/ambiguous/incomplete matches, flags typo correction
  with a non-gating warning, and keeps a write resolved by the AI path alone
  with a non-empty location dispatch-gated by the existing
  `LOCATION_NOT_GROUNDED` behaviour (now specified and pinned by tests); it does
  not gate an AI result with an empty location or a model-supplied grounding
  status, an owner-accepted risk.
- `ai-error-entry-shape`: AI-emitted `errors[]`/`warnings[]` entries follow the
  canonical `{ code, reason, message, httpStatus }` shape defined by the
  prompt, including a `CONFIDENCE_TOO_LOW` example, so they survive
  sanitization.

### Modified Capabilities
(none — no existing spec under `openspec/specs/` covers the AI prompt's
confidence gate or the error shape. `ai-only-resolution-defaults-backfill`,
`intent-divergence-corroboration` and `operation-ambiguity-candidates` are
unaffected)

## Impact

- `prompts/intent-resolution.md`: confidence-scoring rule, typo-handling
  section, output-format examples and a new warnings/errors shape rule.
- **Dispatch safety:** unchanged on the ordinary path: AI-only resolved writes
  with a non-empty location stay `dispatch.ready: false` until `override:true`,
  as today. The protection is a side effect of location grounding rather than a
  service-type check, so it would silently weaken if a future change let AI-only
  locations be marked grounded. The tripwire tests are the guard; `design.md`
  records the coupling for that follow-up. **Widened under two pre-existing
  bypasses** (empty AI location; model-supplied `grounded` status): a fuzzy
  result that the old `< 0.95` rule sometimes refused (about 20% of typo'd runs)
  now always resolves and can be dispatch-ready. The owner has explicitly
  accepted that exposure, with a bounded follow-up that this change does not
  deliver.
- Callers: typo'd intents that previously failed intermittently now resolve
  (with `dispatch.ready: false` and the existing override pattern) and report
  confidence 0.85 rather than 1.0 when the AI scores them as fuzzy matches.
- Tests: new unit tests under `tests/unit/tools/`; the existing integration
  case `handles typo-heavy intent`
  (`tests/integration/tools/intent-edge-cases-1.test.ts:161-171`) only asserts
  when `resolved` is true, so it cannot currently detect this failure and is
  supplemented.
- Docs and changelog: wherever `docs/` describes the confidence threshold or
  typo handling, update it; changelog fragment for the fix.
- Out of scope (separate follow-ups): fuzzy location grounding and
  dispatch-readiness for typo'd locations (a service-type-specific gate must
  accompany it, see `design.md`); pinning `temperature`/`seed`; provider or
  model changes; root-causing regex's `SPEC_NOT_FOUND` on typo'd input;
  lenient code-side parsing of malformed AI errors.
