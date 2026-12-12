## Context

See `proposal.md` for why. Line numbers are `src/tools/intent-resolution.ts` at `main` `6a49a58c` unless another file is named.

### What the fields are

- `entityConfidence.locationStatus` is a service-owned value. The deterministic path always sets it on a resolved
  create (`:3976-3981`: `grounded`, `unverified` or `absent`, and `absent` cannot resolve, `:3995`). No prompt asks the
  AI for it (`grep locationStatus prompts/ shared-prompts/` is empty), the AI's JSON is parsed without a shape check
  (`parseAIResponse`), and `validateAIResolvedResult` does not touch `entityConfidence`. Anything the AI writes there
  is a claim the service never asked for.
- `operation.operationClass` is the catalogue's `x-safety-class` (`operation-classifier.ts:152` derives it from the
  catalogue). The AI writes its own copy.

### Where the AI's value is read

| # | Site | Reads | On the both-resolved path |
|---|------|-------|---------------------------|
| 1 | `reconcileLocationFromRegex` `:858-871` | AI `locationStatus` is overwritten **only if** `regexLocationId` is set (`:861`) and the deterministic path has a status | An AI claim survives when the deterministic result has no `constraints.locationId` |
| 2 | `applyLocationGroundingWarning` `:2312-2335` | `result.entityConfidence.locationStatus === 'grounded'` skips `LOCATION_NOT_GROUNDED` (`:2327`); `result.operation.operationClass` read/destructive skips it (`:2325`) | Reads whatever sites 1 and the merge left. The status read is fixed through site 1; the class read is left (D3) |
| 3 | `validateAIResolvedResult` `:705-719` | the AI's `operationClass` (`destructive`, or `read` with a target id or `listIntents`) exempts the answer from needing `constraints.serviceType` and `specification.specId` | Runs before the merge, on every path |
| 4 | `mergeAIandRegexResultsInner` `:2241-2248` | both sides' `operationClass` labels equal and read/destructive: counts as agreeing, so no `OPERATION_DIVERGENCE` | Both-resolved only |
| 5 | `handleResolveIntentTool` M4 branch `:4391-4404` | `operationClass` read/destructive and `inScope` | Every path |
| 6 | `evaluateDispatchGate` `:4204-4223` | compares the label with the catalogue class and withholds a mismatch | Already catalogue-based; unchanged |

### Probe (the handler-level test the issue asked for)

Run on `main` before any edit, through `handleResolveIntentTool` with a stubbed AI answer, a mocked knowledge base and
the real deterministic path (the unit harness of `intent-resolution-ai-only-dispatch-gate.test.ts`):

| Case (both paths resolved) | Result on `main` |
|---|---|
| `create load balancer in Atlantis`, AI claims `grounded`, deterministic status `unverified` | status `unverified`, `LOCATION_NOT_GROUNDED`, `dispatch.ready: false`. Protected by site 1. |
| `submit the draft intent specification ispec-edge-001` (`authorSpecDraft`), AI answer without the claim | `warnings: [LOCATION_NOT_GROUNDED]`, `dispatch.ready: false`, no token |
| the same AI answer plus `locationStatus: 'grounded'` | `warnings: []`, `dispatch.ready: true`, signed token, `locationStatus: 'grounded'` in the result. **Exposed.** |
| `create load balancer in Sydney DC`, AI labels `createIntent` as `destructive`, `constraints: { locationId }` only, forged `requestBody` | `warnings: []`, `dispatch.ready: true`, token over the AI's forged body. **Exposed.** |
| the same answer with the honest label `create` | `INCOMPLETE_AI_RESPONSE`, AI path dropped, `AI_PATH_FAILED`, deterministic body signed |
| `list all intents`, AI says `deleteIntent` labelled `read` | no warning, `listIntents` (the deterministic operation) ready. The AI's disagreement is hidden. |
| the same with the honest label `destructive` | `OPERATION_DIVERGENCE`, `dispatch.ready: false` |

Reading the probe:

- **The exposure is real but narrow.** It needs a deterministic result with no status (`authorSpecDraft`;
  `createSpecification` never reaches the AI, `:2549`; read and destructive results are exempt from the grounding
  warning anyway), or an AI that lies about the class. Impact stays low: a location is irrelevant to the fixed
  activation body, and the class lie produces a body that a complete, honestly-labelled AI answer could also carry
  (the merge trusts the AI's body when the operations agree, as it always did).
- **What is new is that the AI can choose which check applies.** Site 3 lets the label turn off the completeness
  check, which is the check that sends an incomplete AI answer to the deterministic body. That is a trust inversion
  independent of what a complete answer may contain.

## Goals / Non-Goals

**Goals**

- On a both-resolved result, `entityConfidence.locationStatus` is what the deterministic path computed, or absent.
- The AI's `operationClass` label never decides the completeness exemption or the read/destructive agreement: the
  catalogue's class of the named operation does.
- `TARGET_ID_REQUIRED` fires for a catalogued, in-scope read or destructive operation that requires a target and has
  none, whatever the result's labels say.
- Honest AI answers behave exactly as before (every changed decision is an equality that holds when the label equals
  the catalogue class).

**Non-Goals**

- **Item 2** (the caller's `submit` on an AI-only body). An owner decision; not implemented.
- Changing the label-keyed skip in `applyLocationGroundingWarning` (D3).
- Rewriting the label. `evaluateDispatchGate` withholds a disagreeing label on purpose (its design: ignoring a
  label that says `read` for a write would turn "ready, no token" into "ready, with a token").
- Stripping `locationStatus` from every AI answer (D2).
- Recomputing `inScope` or `reason` in `evaluateDispatchGate` (its requirement says they are not recomputed there).
  `reason: 'defined'` stays a label in the M4 branch; only the classifier knows whether an operation was stated or
  inferred.
- The `authorSpecDraft` request body (Open Questions 1) and a `target.id` the AI writes.

## Decisions

### D1. Probe first, and let it decide

The issue made "is the both-resolved exposure real" the first question and a handler-level test the way to answer it.
The probe table above is that answer, and the tests of tasks 2.x are its permanent form (a differential pair per
field: the same AI answer with and without the claim must give the same gate outcome).

### D2. The status fix lives in the both-resolved merge, not at the AI boundary

`reconcileLocationFromRegex` already says "grounding status can only ever come from regex's deterministic exact-alias
check ... sync unconditionally" (`:863-871`), but the sync sits after the `if (!regexLocationId) return` at `:861`
and only writes when the deterministic path has a status. The change moves the sync above that return and, when the
deterministic path has no status, removes the AI's value:

```ts
if (target.entityConfidence) {
  const deterministicStatus = regexResult.entityConfidence?.locationStatus;
  if (deterministicStatus) target.entityConfidence.locationStatus = deterministicStatus;
  else delete target.entityConfidence.locationStatus;
}
if (!regexLocationId) return;
```

*Why here.* It is the only place both statuses meet, it is three lines, and it leaves the AI-only branch exactly as
it is.

*Alternative: strip `entityConfidence.locationStatus` in `validateAIResolvedResult`* beside `stripAiServiceFields`.
Cleaner as a trust boundary, and it would also stop the claim echoing to the caller on an AI-only or unresolved
result. Rejected for this change because (a) it changes the AI-only warning set for an AI-claimed `grounded` from
`[DETERMINISTIC_PATH_FAILED, AI_ONLY_UNCORROBORATED]` to `[DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED]`, which
the AI-only tripwire pins at handler level (`BYPASS_CASES` in `intent-resolution-ai-only-dispatch-gate.test.ts`) and
whose archived design deferred exactly this strip (`2026-11-22-harden-ai-only-dispatch-gate` D4, Open Questions);
(b) `validateAIResolvedResult` is where issue #239's AI `operationCandidates` strip is being written, so editing it
for status as well widens the merge-conflict surface. It stays available as a follow-up.

*Residual (known limitation).* On an AI-only or unresolved result an AI-written `locationStatus` still reaches the
caller. Dispatch is not affected (AI-only is held by `LOCATION_NOT_GROUNDED` or `AI_ONLY_UNCORROBORATED`, an
unresolved result is not dispatch-ready), but a caller that displays the field could show a claim nobody verified.

### D3. The class decisions use the catalogue's class of the named operation

Two sites change from "the label the AI wrote" to `catalogueClassName(operation)` (`:2348`, already used by the
AI-only backstop for the same reason):

- **Completeness exemption (`:705-719`).** Exempt iff the catalogue class of the AI's operation is `destructive`, or
  `read` with a target id or the operation `listIntents`. Same predicate, with the class from the catalogue. An
  operation the catalogue does not contain (`absent`) is never exempt, so it needs a service type and a specification.
- **Class agreement (`:2241-2248`).** `readOrDestructiveClassAgrees` becomes: the catalogue classes of the AI's
  operation and of the deterministic operation are equal and are `read` or `destructive`. The deterministic
  operation's label already equals its catalogue class (the classifier derives it), so only the AI side changes.

*Why the catalogue and not "label equals catalogue".* `evaluateDispatchGate` withholds a disagreeing label, and
`aiOnlyResultIsCorroborated` denies on one; both can only deny. These two decisions are *relaxations* (they skip a
check or suppress a warning), so they must never follow a value the AI controls. Using the catalogue class alone, a
mismatching label does not widen anything and is still withheld at the gate.

*Not changed: the label-keyed skip in `applyLocationGroundingWarning` (`:2325-2326`).* An earlier draft of this change
keyed it on the catalogue too, and the run of the existing files (D7) showed the cost: six handler-level assertions in
`intent-resolution-ai-only-hold-operation-match.test.ts` and `intent-resolution-fail-closed-dispatch-gate.test.ts`
(an AI-only `createIntent` labelled `read` or `destructive`) moved from `AI_ONLY_UNCORROBORATED` to
`LOCATION_NOT_GROUNDED`. Dispatch stayed withheld in every one, so there is no safety gain, and those assertions exist
to prove that the provenance backstop, not the location warning, holds a label bypass. Changing the skip would retire
that coverage. It has no dispatch exposure of its own: on an AI-only result the backstop holds it, and on a
both-resolved result the operation is the deterministic one on a match (honest class) or the result carries
`OPERATION_DIVERGENCE`, now that the agreement above no longer follows the label.

*Behaviour change.* Only for a label that differs from the catalogue class of the AI's own operation name. Honest
answers are unchanged.

### D4. Item 3 keeps the class set and takes it from the catalogue

The M4 branch (`:4391-4404`) becomes: the operation is in the catalogue, `x-in-scope` is true, the catalogue class is
`read` or `destructive`, `x-requires-target` is true, `reason === 'defined'`, and no target id. It no longer reads the
result's `operationClass` or `inScope`.

*Why contained.* One condition in one branch of an existing if-chain; the class set (read, destructive) is unchanged,
and so is every honest outcome. It is not widened to `conditional` operations that require a target
(`replaceIntent`, `replaceDraft`): that would change behaviour for honest answers, which this change avoids.

*What changes for a lie.* A label that hides a missing target (`getIntent` labelled `create`, or `inScope: false`)
gets `renegotiationNeeded: true`, `renegotiationReason: 'TARGET_ID_REQUIRED'`, `dispatch.ready: false`, where it used
to fall through to a plain withheld result. A label that claims `read` on an operation that is not one (`createIntent`
labelled `read`) no longer renegotiates; it needs no target, so there is nothing to ask for.

### D5. No new warning, no new field

Every change either removes an AI claim or reads the catalogue. No `warnings[]` entry is added; `dispatch.ready` only
goes from true to false for item 1; the `RESOLVE_INTENT_TOOL_*_SCHEMA` schemas and REST paths are untouched.

### D6. Test strategy (TDD) and the scripted AI provider stub

The pure-handler harness of the AI-only tripwire (stubbed `toolLoop`, mocked knowledge base, real deterministic path)
is the primary seam: it runs here, in the unit job, with no cluster. The scripted AI provider stub added by issue
#241 (`tests/integration/helpers/ai-stub.ts`, CI job `ai-stub`) needs a kind cluster, `OPENAI_API_KEY` and the private
knowledge-base submodule, none of which exist on this machine, and its fixtures come from the deterministic result of
the live knowledge base. The differential tests therefore run at handler level, with the same AI JSON the stub would
serve. An end-to-end case on the stub is **not added by this change**: it could not be run before the PR, and an
unrun integration test is worse than none. It can be added in the `ai-stub` batch once a runner with the cluster is
available; the unit file names the exact AI JSON to script.

### D7. Test-impact audit

Run, each file on its own: `intent-resolution-ai-only-dispatch-gate`, `intent-resolution-ai-only-hold-operation-match`,
`intent-resolution-fail-closed-dispatch-gate`, `intent-resolution-corroboration`, `intent-resolution-merge`,
`intent-resolution-divergence-gate`, `intent-resolution-location-gate-rescue`, `intent-resolution-read-delete-skip-ai`,
`intent-resolution-spec-activation`, `intent-resolution` and `operation-handler-wiring`. Counts before and after, and
any assertion that pinned the old trust, are recorded in the PR.

## Risks / Trade-offs

- **[Behaviour change] A both-resolved `authorSpecDraft` whose AI answer carries a location now carries
  `LOCATION_NOT_GROUNDED` and needs `override:true`, as it already did when the AI did not claim `grounded`.** →
  Mitigation: that is the status the deterministic path computed (none); the direction is the safe one and the
  changelog says so.
- **[Behaviour change] An AI answer labelled `read` or `destructive` for an operation the catalogue says is neither
  now needs a service type and a specification, and is treated as `INCOMPLETE_AI_RESPONSE` without them.** →
  Mitigation: the honest label and the catalogue agree for every real operation; a mislabelled answer was already
  withheld at the gate and is now rejected earlier.
- **[Test churn] Tests that built an AI answer whose label differs from its own operation's catalogue class.** →
  Mitigation: D7 runs every file that can see this; a changed assertion is justified in the PR, not edited silently.
- **[Merge conflict with #239]** → Mitigation: this change edits statements inside four existing functions and adds
  none; it touches neither `validateAIResolvedResult`'s sanitising calls nor the output schema.

## Migration Plan

Code-only change in one file plus tests; no data, schema, config or API-shape change. Rolls out with the service;
rollback is a revert of the commit. No deployment ordering. The only observable difference is the extra gate on the
rare inputs above.

## Open Questions

1. **The `authorSpecDraft` request body on the both-resolved path.** `stripUnknownRequestFields` is skipped for
   `authorSpecDraft` because "buildSpecActivationBody is a hardcoded, zero-input constant"
   (`handleResolveIntentTool`, `:4264-4275`), but on a both-resolved result the merge returns the AI's `requestBody`,
   not the constant. The probe signed `{ lifecycleStatus: 'ACTIVE', extra: 'x' }` with `dispatch.ready: true` when the
   AI left `locationId` empty. This is a body question, like item 2, and is **not** changed here; it needs an owner
   decision (take the deterministic body, or strip) and probably its own issue.
2. Whether to strip `entityConfidence.locationStatus` at the AI boundary (D2 alternative) once #239 has landed and the
   AI-only tripwire can be updated in the same change.
3. Whether the M4 branch should cover every catalogue operation that requires a target, not only read and destructive
   ones (D4). Item 3 did not ask for it.
