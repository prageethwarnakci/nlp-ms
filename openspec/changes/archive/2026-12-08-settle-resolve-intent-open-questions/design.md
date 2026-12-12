## Context

See `proposal.md` for the five decisions. Line numbers are `src/tools/intent-resolution.ts` at `main` `c6ca6fd0`, before this
change's edit, unless another file is named. The decisions are the owner's, delegated to the dispatcher on 2026-12-04 (#326; #240,
last comment). This document records how each is implemented, the one place where the implementation is narrower than the
decision's words (D2), and why.

### Reproduction (through `handleResolveIntentTool`, on `c6ca6fd0`)

A throwaway probe (not committed) used the shared scripted-AI harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`)
with the real deterministic path. The committed tests then pinned the same cases RED before the code changed (`tasks.md`).

| # | Request and AI answer | Before | After |
|---|---|---|---|
| 1a | `show the surgical slice with load balancing intent in Sydney`, two KB domains, AI fails | `TARGET_ID_REQUIRED`, `guidance` = the domain-ambiguity sentence only | the domain-ambiguity sentence, a space, the id sentence |
| 1b | `delete the surgical slice ...`, AI fails | resolved (the delete's fast path is not ambiguous), id sentence | unchanged |
| 1c | `submit the surgical slice ... draft in Sydney`, AI fails | `TARGET_DRAFT_REQUIRED`, domain-ambiguity sentence | unchanged |
| 1d | `show intent int-1234 for the surgical slice with load balancing in Sydney`, AI fails | resolved, `dispatch.ready: true` (the id alone settles it) | unchanged |
| 2a | `create surgical slice in Sydney`, AI resolves with no `entityConfidence` | no `entityConfidence`, `LOCATION_NOT_GROUNDED`, not ready | deterministic numbers, `grounded`, no warning, ready with a token |
| 2b | the same, AI `entityConfidence: "high"` (removed at ingress) | as 2a before | as 2a after |
| 2c | the same, the AI's numbers present (control) | `grounded`, ready with a token | unchanged |
| 2d | AI names `AU-VIC-MEL-001`, no numbers | `LOCATION_DIVERGENCE`, `LOCATION_NOT_GROUNDED`, not ready | unchanged |
| 2e | `create surgical slice in Atlantis`, no numbers (deterministic `unverified`) | `LOCATION_NOT_GROUNDED`, not ready | unchanged |
| 2f | deterministic path does not resolve, no numbers | `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED`, not ready | unchanged |
| 4 | AI entity numbers 1 / 0.7 / 1 | `confidence: 0.7`, ready with a token | unchanged |
| 240a | AI only, `save as draft: ...`, caller `submit: true`, AI body `submit: false` | body `false`, warning "...this request body has submit:false..." | body `true`, warning "...forcing Acknowledged..." |
| 240b | AI only, plain text, caller `submit: false`, AI body `true` | body `true` | body `false` |
| 240c | AI only, caller omits `submit`, AI body `false` | body `false` | unchanged |
| 240d | AI only, caller `true`, AI body `true` | body `true`, "forcing Acknowledged" | unchanged |

Item 3 needs a catalogue that holds an operation out of scope (the real one holds none), so it is reproduced in the committed
test with the catalogue fixture of #304 (`INTENT_OPERATION_CATALOGUE`): an AI-only `getIntent` labelled in scope is withheld
and nothing is logged about it.

## Goals / Non-Goals

**Goals**
- Each decision implemented as #326 and #240 state it, and every other result unchanged.
- No dispatch decision looser than the deterministic path's own answer for the same input.

**Non-Goals**
- The top-level `confidence` (item 4 is documentation; item 2 does not change it either, D2).
- `renegotiationReason`, `dispatch`, the M4 conditions, the `TARGET_DRAFT_REQUIRED` sentence.
- The dispatch gate's decisions, token and `withheld` reasons (#237 owns that branch this round).
- `validateAIResolvedResult` (#327), target extraction (#328), the verification step (#236).
- Any MCP tool schema. `RESOLVE_INTENT_TOOL_INPUT_SCHEMA.submit`'s description already states the rule D5 enforces, so it is
  not changed.
- Adding a `submit` to a body that carries none (D5).
- Whether the submit-override warning belongs on a specification activation (`check-ai-claimed-class-and-status` Open
  Question 6).

## Decisions

**D1. Item 1: the `TARGET_ID_REQUIRED` branch appends, `TARGET_DRAFT_REQUIRED` does not.** The id sentence becomes a constant,
`TARGET_ID_GUIDANCE`; the branch writes `keepsServiceGuidance(r) ? `${r.guidance} ${TARGET_ID_GUIDANCE}` : TARGET_ID_GUIDANCE`
(was: write only when `keepsServiceGuidance` is false, `:4920-4922`). Why: the decision names "a read or destructive operation
that needs an id and has none", which is exactly this branch's condition (the catalogue's class is read or destructive and
`requiresTarget`, `:4908-4917`); 1d shows the id alone settles the deterministic ambiguity there, so asking for both in one
round saves the caller a round. The draft branch keeps the sentence alone: an id does not settle the ambiguity for a draft
submission or activation (#294 design, P3 and P7). Alternatives:
- Append in both branches. Rejected: contradicts the decision's scope, and for a draft the caller must clarify the service
  anyway.
- Append only when `ambiguous` (not on a `refinementNeeded`-only result with the service-type sentence). Rejected: the id is
  needed for a read or delete whatever the other sentence says, so appending is true on every kept sentence; the two are not
  distinguishable through the harness (#294 design, option d).
- A new sentence that merges both clauses. Rejected: the two service sentences are kept byte for byte, so a caller matching
  either still finds it.

**D2. Item 2: carry the deterministic numbers and status only when the same grounded location, service type and specification
are named.** `reconcileLocationFromRegex` becomes a wrapper: before the reconcile it computes `deterministicGroundingFor(target,
regexResult)` (only when the AI answer has no `entityConfidence`), runs the old body, now `reconcileLocationValueFromRegex`,
unchanged, and then attaches the object and logs one info line. `deterministicGroundingFor` returns an object only when the
deterministic status is `grounded` and `deterministicEntityConfidence` (#313's rule: the deterministic number for an entity only
where both paths resolved the same non-empty value) gives all three numbers. The output schema requires all three numbers when
`entityConfidence` is present (`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` `:340-345`), so a status cannot be carried alone.

- **Where this is narrower than the decision.** The decision's condition is the same grounded `locationId`. When the AI names
  that location but another service type or specification, the deterministic serviceType or spec number describes another
  value, no honest number exists for the AI's, and #313 D4 forbids inventing one. That case stays held, as today
  (`LOCATION_NOT_GROUNDED`), and is pinned. It is the stricter side, so no decision is looser; the same answer with the AI's own
  numbers is dispatch-ready, as before.
- **Why attach after the reconcile, not inside it.** Inside, the override branch's recompute (`:1090-1095`) would set the
  top-level `confidence` from the deterministic numbers: on an answer whose broken `confidence` #313 removed, that put back a 1
  (#313's pin "nothing boosts it to 1" failed). Item 2 decides the status, not that number. Attached after, the reconcile runs
  exactly as before (its LOCATION_DIVERGENCE, its override log, its nested-body sync) and only the object is added.
- **Why "same location" is the AI's own locationId.** It is read before the reconcile, which overrides a different AI location
  with the deterministic one (`:1037-1040`, `:1071`); read after, 2d would carry a status for a location the AI did not name. 2d stays as
  it was: `LOCATION_DIVERGENCE` and `LOCATION_NOT_GROUNDED`.

Alternatives:
- Copy the deterministic `entityConfidence` whole. Rejected: its serviceType and spec numbers can describe values the result
  does not carry (above).
- A hidden mark (a symbol key) that suppresses `LOCATION_NOT_GROUNDED` without a visible status. Rejected: the decision says the
  result carries the status, and a release the caller cannot see is harder to audit.
- Rebuild at ingress (`checkAiEntityConfidence`). Rejected: ingress runs before the merge and on every path, and the decision
  is about the both-resolved merge only.

**D3. Item 3: the gate takes an optional log context.** `evaluateDispatchGate(result, log?: { logger, requestId })` writes
`'Dispatch withheld: the catalogue holds the operation out of scope'` with `{ requestId, operation }` beside the catalogue
scope check (`:4674`), and the handler passes `{ logger, requestId }` (`:4940`). The operation is a catalogue operationId at
that point (`getOperationMeta` found it, `:4671-4672`), not free text. The decision object is unchanged, and the same with or
without `log`, so the existing predicate-level tests and `intent-resolution-operation-core-fields.test.ts` call it as before.
A result labelled out of scope returns at the first check (`:4669`) and is not logged, as #304's design already said; the open
question was about the catalogue check (#304 D2 c). Alternative: return a flag in the decision and log in the handler. Rejected:
it adds a field to the decision (#237 reads it) and puts the line in #237's region rather than "beside the catalogue scope
check".

**D4. Item 4: no code change; the guide says what `confidence` means.** On a result the AI path resolved, the top-level number is
the minimum of the AI's entity numbers (recomputed at ingress, `:3108-3114`), raised to 1 when both paths report at least 0.95
(`:2658-2663`, `:2704-2713`), or recomputed by the location reconcile (`:1090-1095`); on a deterministic result it is the
deterministic path's. Readiness is `evaluateDispatchGate`'s, which never reads it. A scenario and a unit pin record that a 0.7
result is ready with a token and has the decision of the same answer at 1.

**D5. #240 item 2: `applyExplicitSubmit`, just before the warning.** In the handler, before `applySubmitOverrideWarning`
(`:4779`): when the caller's `submit` is a boolean, the result is resolved (strictly `true`, the warning's test), and its
`requestBody.submit` is a boolean that differs, the body is replaced by a copy with the caller's value and one info line is
written (`requestId`, the value). Why here and with this reach:
- It is the warning's reach, which is "the reach of the deterministic builder" (`:912-913`), so a read, a destructive
  operation, a specification body and an unresolved result are untouched, and no `submit` is added to a body without one (a
  `createSpecification` body has no slot for it: it would be sent downstream).
- On a body the deterministic path wrote it is a no-op by construction (`effectiveSubmit`, `:4462`; `reconcileDraftFromRegex`,
  `:946-966`). It therefore changes the AI-only result and the AI side that the domain-ambiguity divergence keeps
  (`chosen = { ...confidentResult }`, `:2393`), which is also a body only the AI wrote. The input contract promises the rule in
  both directions on every path, and both are held (`AI_ONLY_UNCORROBORATED` or `LOCATION_NOT_GROUNDED`; `DOMAIN_AMBIGUITY_DIVERGENCE`),
  so imposing cannot make anything ready; it fixes what an `override: true` dispatch would send.
- Before the warning, so the warning describes the body that results; before the gate, so the confirmation token is signed over
  it.

Alternatives:
- In the merge's AI-only branch (`:2563-2586`). Rejected: it needs `submit` threaded through `mergeAIandRegexResults` (eight
  parameters, exported, called from tests and `applyLocationGate`), and it misses the divergence branch's AI body.
- Also write `submit` into an AI body that has none. Rejected: it adds a field to a body, which the decision does not name; the
  prompt always shows `submit` in the body (`prompts/intent-resolution.md`), so it is reported as a follow-up instead.

`buildSubmitOverrideWarning` keeps its `bodySubmit` parameter and its false wording: through the handler the body is now always
`true` when the warning fires, but the function is exported, pinned on its own, and still describes a body handed to it as is.
For an AI-only specification activation the AI's `submit: false` now becomes `true` before the warning, so the wording is the
"forcing Acknowledged" one; the returned body is still the constant (`applySpecActivationBody`, `:4788`), and the existing
characterisation pin is updated to say so.

**D6. No new integration test.** Every changed outcome needs a scripted AI answer (items 2 and 5), an AI failure plus a
two-domain knowledge base (item 1), or a catalogue override (item 3). The scripted-AI integration file
(`tests/integration/tools/ai-stub-resolve-intent.test.ts`) is owned by #236 this round, and a live-AI test cannot produce these
answers on demand. The unit tests drive the real handler with the real deterministic path, as #294 D7 and #314 did. No existing
integration assertion pins the changed text or body (checked: `intent-resolution-6`, `intent-edge-cases-2`, `ai-stub-resolve-intent`).

## Risks / Trade-offs

- [A caller matched the exact `guidance` of a blocked read or delete] → it now has the id sentence after it. Mitigation: the
  ambiguity sentence is unchanged and first; `renegotiationReason` is unchanged; changelog and guide say so.
- [Item 2 releases a hold] → only where the deterministic path grounded the same location and names the same service and
  specification, i.e. where the deterministic path alone is dispatch-ready with the same decision (pinned: the decision equals
  the deterministic path's and the honest answer's). Every near miss is pinned held.
- [D5 changes a body the AI wrote] → only its `submit`, only to the caller's explicit value, and only on results that are held;
  an omitted `submit` is untouched. The warning, which describes that body, is computed after it.
- [The scope log adds an operation name to a log line] → a catalogue operationId, never AI text; the fail-closed line's
  no-operation-name rule is about that other entry.
- [Data drift: #237 also edits the gate branch and the dispatch-ready requirement] → this change touches the gate call's
  arguments and the requirement's scope sentences only; a merge of `main` and a re-run of the files settles it.

## Migration Plan

No migration: no stored data, schema or configuration change. Rollback is reverting the commit; the effects are the response
fields above and two log lines.

## Open Questions

1. An AI body with no `submit` on an AI-only result keeps none when the caller sent one (D5). The prompt always writes it; adding
   it would change a body's shape. Not decided here.
2. Item 2 stays held when the AI names another service type or specification with no numbers (D2). Releasing it would need a
   number the service does not have; the owner may prefer to cross-check the AI's service type against the deterministic one
   instead (#296 follow-up 4).
