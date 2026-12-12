## Context

See `proposal.md`. Every line number is `src/tools/intent-resolution.ts` at `main` `6739867b` (before this change)
unless another file is named. Everything below was read from the code and run through the real handler, not assumed.

### What earlier merges already did (the issue's line numbers are from `0faf53f4` and have moved)

| Issue item | Merged | What it did | Where on `main` |
|---|---|---|---|
| 1, `locationStatus` | #254 (`52d87dce`) | The deterministic status overwrites the AI's, or removes it when there is none, whether or not a location was named | `reconcileLocationFromRegex` `:942-945`, called `:2280` |
| 1, `operationClass` | #254 | The completeness exemption and the read/destructive agreement read the catalogue's class of the named operation, not the label | `:774` (`validateAIResolvedResult`), `:2357-2363` (merge) |
| 1, `operationClass` | #273, #280 | The kept AI operation object is checked: an out-of-vocabulary `operationClass` of any type becomes `unknown`, a non-boolean `inScope` becomes the catalogue's scope, a non-catalogued `operation` becomes `unknown` | `checkAiOperationObject`, `operation-classifier.ts:610-671`, called `:664` |
| 1, both-resolved | (older) | On a name match the merge replaces the AI's operation with the deterministic one, so the AI's label does not survive | `:2365-2371` |
| 3, `TARGET_ID_REQUIRED` | #254 | Decided by the catalogue entry: in scope, class `read` or `destructive`, requires a target; no longer by `operationClass` or `inScope` labels | `:4539-4552` |
| gate | #231 | `evaluateDispatchGate` compares the label with the catalogue class and withholds a disagreement; `inScope` is read from the result | `:4319-4340` |

The comment at `:3791` and the `operationClass === 'destructive'` test at `:3793` are in `intentRegexResolution`, the
deterministic path. They read the classifier's own object, whose `operationClass` is the catalogue's class by
construction (`make()`, `operation-classifier.ts:152`), so no AI value reaches them.

### Probe (the handler-level tests the issue asked for), run on `main` before any source edit

Through `handleResolveIntentTool` with a stubbed AI answer, the harness knowledge base and the real deterministic path
(`tests/unit/tools/helpers/reasoning-summary-harness.ts`). The AI-written value is the only difference inside each pair.

**Item 1, both paths resolved** (six cases: `createIntent` grounded, `createIntent` unverified, `authorSpecDraft`,
`deleteIntent`, `getIntent`, `listIntents`; each checked to resolve on both paths):

| AI-written value | Compared with | Result on `main` |
|---|---|---|
| `locationStatus` `grounded`, `unverified`, `absent` | the same answer without it | identical warnings, status, operation, `dispatch.ready`, token presence and signed body, in all six cases |
| `authorSpecDraft` (the case the issue named: the deterministic half has no status) with `grounded` | the same answer without it | no status in the result, `LOCATION_NOT_GROUNDED` present, `dispatch: { ready: false }` |
| `operationClass` `read`, `create`, `conditional`, `destructive` (whichever is wrong), `banana`, `42`, `null`, `['read']` on the same operation | the honest label | identical result in all six cases: the deterministic operation replaces the AI's, so the label never survives |
| `deleteIntent` labelled `read`, deterministic also `deleteIntent` | (the issue's example) | the honest delete: `operationClass: destructive`, `ready: true` **with** a token over a `deleteIntent` body, never a tokenless ready |
| `createIntent` labelled `read`, deterministic `createIntent` in an unverified location | the honest label | `LOCATION_NOT_GROUNDED` present, `dispatch.ready: false` (the label-keyed skip at `:2440-2441` is not reached with the AI's label) |
| AI `deleteIntent` labelled `read`, `create`, `conditional`, `banana`, `42`, `null`, `['read']` against a deterministic `listIntents` (the one both-resolved case where the AI's operation survives) | | `OPERATION_DIVERGENCE`, `dispatch: { ready: false }`, no token, every label |

**Item 3, the M4 gate** (AI-only complete answer; one both-resolved disagreement):

| Case | Result on `main` |
|---|---|
| `getIntent` or `deleteIntent`, no target id, `operationClass` `banana`, `42`, `null`, `['read']`, `{x:1}` (each becomes `unknown`) | `TARGET_ID_REQUIRED`, `renegotiationNeeded`, `dispatch.ready: false` |
| `getIntent`, no target id, `inScope` `'yes'`, `1`, `null`, `false` | the same |
| `listIntents` or `createIntent`, no target id, a broken `operationClass` | no `TARGET_ID_REQUIRED` (needs no target) |
| AI `getIntent` with no target id kept against a deterministic `deleteIntent int-7`, label `read`, `create`, `banana`, `42`, `null`, `['read']` | `OPERATION_DIVERGENCE` and `TARGET_ID_REQUIRED`, `ready: false`, for every label. The warning list differs: a label that is not `read` also leaves `LOCATION_NOT_GROUNDED` and `DETERMINISTIC_PATH_PARTIAL` (the stricter direction) |

**Reading the probe.** On both-resolved results nothing the AI writes in these two fields changes a dispatch decision.
Every dispatch-ready result carries the deterministic operation (with the catalogue's label) except where
`OPERATION_DIVERGENCE` holds it. Every path where the AI's own label survives (AI-only, divergence, unresolved) is held
by a different check (`AI_ONLY_UNCORROBORATED`, `OPERATION_DIVERGENCE`, `RESULT_NOT_SETTLED`,
`OPERATION_CLASS_MISMATCH`). Items 1 and 3 need no source change.

Two further things were checked and are **not** exposures:

- **`inScope` in `evaluateDispatchGate` (`:4321`)** is read from the result, not the catalogue. Every operation in
  `catalogue/intent-operations.openapi.yaml` has `x-in-scope: true` (16 of 16), so the only value an AI can write that
  differs from the catalogue is `false`, which holds the result. Nothing to recompute today.
- **A broken `reason`** is removed by `checkAiOperationObject` (`operation-classifier.ts:646-649`) and the M4 branch needs `reason ===
  'defined'` (`:4540`), so it is skipped and the result is a plain withheld one (`evaluateDispatchGate` also needs
  `defined`, `:4321`). Withheld either way; the renegotiation question is just not asked.

### Item 2: what the warning says and when it is untrue

The warning is added by `applySubmitOverrideWarning` (`:859-873`, called `:4415`) for a resolved result with a boolean
`requestBody.submit`, with `buildSubmitOverrideWarning`'s text (`:840-848`): "...but submit:true was provided — forcing
Acknowledged...".

| Path | Where the body's `submit` comes from | "forcing Acknowledged" true? |
|---|---|---|
| deterministic alone, or the location-gate rescue | the builder writes `effectiveSubmit`, which is the caller's explicit value (`:4118`) | yes |
| both resolved | `reconcileDraftFromRegex` overwrites the AI's with the deterministic one (`:888-908`, called `:2276`) | yes |
| **AI-only** (deterministic failed) | **the AI's own `requestBody.submit`**; `reconcileDraftFromRegex` is not reached. The AI is told "Submit: true (explicit override — use this regardless of NLP draft keywords...)" (`:2675`) but nothing checks it | **no, when the AI wrote `false`** |

Shown through the handler (`installKb({ emptyPasses: 99 })`, query `save as draft: create surgical slice in Sydney`,
`submit: true`, AI body `submit: false`): `requestBody.submit` is `false`, the warning says "forcing Acknowledged", and
`dispatch.ready` is `false` (`DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED`). The text claims something the body
does not do. It is not a gating or dispatch problem: that result is withheld for its own reasons, and an AI-only write
reaches dispatch only through the caller's `override: true` (`dispatch-intent.ts:343-394`).

## Goals / Non-Goals

**Goals**
- Settle items 1 and 3 on evidence, and leave the evidence as tests that fail if an AI-written value starts deciding
  something again.
- The submit-override warning never says the body is forced to Acknowledged when its `requestBody.submit` is `false`.

**Non-Goals**
- **Any change to a request body**, in particular imposing the caller's explicit `submit` on an AI-only body (Open
  Question 1).
- Any change to a dispatch decision, a gate, a warning's `code`, `reason` or `httpStatus`, the MCP tool schemas or a
  REST path.
- Items 1 and 3 source changes (none are shown to be needed).
- The AI-only echo of an AI-written `locationStatus`, the label-keyed skip in `applyLocationGroundingWarning`, and
  recomputing `inScope` in `evaluateDispatchGate` (see Open Questions 2 to 4).

## Decisions

### D1. Items 1 and 3 are closed by evidence, with no source change
The exposure #254 fixed is gone and #273/#280 did not reopen it (probe above). Re-implementing, "strengthening" or
moving a fix that tests show is working would widen the diff in a file other units edit this round for no gain. The 96
new tests are the deliverable for these items. They extend `intent-resolution-ai-field-trust.test.ts` (same helpers, no
copy) with the cases the issue named, the shapes #280 now produces, and a table over the six both-resolved operations.

*Alternative: also strip `locationStatus` at the AI boundary.* Considered in #254 (D2, Open Question 2). It would change
the AI-only warning set that `BYPASS_CASES` in `intent-resolution-ai-only-dispatch-gate.test.ts` pins, for a value
that is only echoed, not decided on. Not shown to be exposed, so not done.

### D2. Item 2: the same warning, with the wording that is true of the body it is attached to
`buildSubmitOverrideWarning(intent, submit, bodySubmit = true)`: when `bodySubmit` is `false` the message says the body
has `submit:false`, creates a Draft, and did not get the caller's `submit:true`. `applySubmitOverrideWarning` passes
`body.submit`, which it has already checked to be a boolean. The default keeps the deterministic builder's call
(`:4121`) and every existing test of the long-standing text byte-for-byte.

*Why the text and not the body.* The task is explicit: the body question is the owner's. The text is the only part
that is wrong by construction, and the fix changes no value, decision or field.

*Alternative: leave the warning off when the body is `false`.* Rejected: the caller sent an explicit `submit: true`
and the service did not apply it. That is exactly what the warning exists to report, and silence would hide it.

*Alternative: a new reason or code for the "not applied" case.* Rejected: `NL_DRAFT_OVERRIDDEN` is service-owned and
listed in `SERVICE_OWNED_WARNING_REASONS` and the drift guards (`intent-reasoning-summary.ts:164`); a second reason
means vocabulary, docs and guard churn for one sentence. The reason still names the conflict (an explicit `submit:
true` against a draft request in the text); the message says what the service did about it. A caller that matches on
`reason` is unaffected.

*Alternative: impose the caller's `submit` on the AI-only body so the old text is true.* Not done; Open Question 1.

### D3. No dispatch decision changes, so there is no "stricter hold" to justify
Nothing the change touches reads the message. `NL_DRAFT_OVERRIDDEN` is not in `DISPATCH_GATING_WARNING_REASONS`, so
`dispatch.ready`, the token and `guidance` are unchanged (a test compares an AI-only `submit:false` run with a
`submit:true` run and requires identical reasons, `dispatch.ready`, token presence and body apart from `submit`).

### D4. The user guide says what the warning means on that path
`docs/nlp-natural-language-guide.md` says "the request is submitted". That is true except on the AI-only path with an AI
body of `submit:false`. One sentence is added. The guide's examples are unchanged; the new sentence describes behaviour
shown by the unit tests, not a new command or output.

### D5. Test strategy and the shared helpers
Handler-level unit tests (stubbed AI answer, real deterministic path) run in the unit job with no cluster, and the task
forbids creating one. No integration test is added or changed, and `ai-stub-resolve-intent.test.ts` is untouched
(owned by #277 this round). The one new shared constant (`SUBMIT_OVERRIDE_NOT_APPLIED_WARNING`) sits beside
`SUBMIT_OVERRIDE_WARNING` in `reasoning-summary-harness.ts` and is spelled out in full on purpose: a test that read the
production text could not catch a change to it.

## Risks / Trade-offs

- **[A caller matches the message text]** A client that string-matches "forcing Acknowledged" no longer matches in the
  AI-only `submit:false` case. → Mitigation: the text is documented as prose, `reason` and `code` are the
  machine-readable parts and are unchanged; the case is rare (an AI that ignored the explicit value) and was
  misleading before.
- **[The new wording drifts from the old]** → Mitigation: both strings are pinned in full in the harness and the old one
  has its existing tests.
- **[An AI-only activation]** The new wording is not true of an activation's returned body either (Open Question 6).
  → Mitigation: no worse than before (the old wording was untrue there too); pinned so it stays visible; the decision
  belongs to the owner of the activation change's Open Question 3.
- **[A reader takes "did not apply" as the service's final word]** → Mitigation: it says what the body does; the
  open decision is recorded below, not hidden.

## Migration Plan

Code-only change in one function pair plus tests, one doc sentence and this change folder; no data, schema, config,
API-shape or ordering concern. Rollback is a revert.

## Open Questions

1. **Should the service impose the caller's explicit `submit` on an AI-only body?** (Owner decision; the issue's item 2.)
   On an AI-only result `reconcileDraftFromRegex` is not reached (`:2276` runs only when both paths resolved), so the body
   keeps the AI's `submit`. Imposing the caller's value would make the old text true by construction, but it changes a
   body, and the AI-only write is the case the service holds (`AI_ONLY_UNCORROBORATED`, `LOCATION_NOT_GROUNDED`) because
   nothing deterministic corroborates it. Default taken: **no change to any body**; the warning now tells the truth about
   what the body does. This is why the PR says `Refs #240`, not `Closes #240`.
2. An AI-written `entityConfidence.locationStatus` on an AI-only or unresolved result is still echoed to the caller
   (probe: `status: "grounded"`, `AI_ONLY_UNCORROBORATED`, `ready: false`). Dispatch is held; the field is display-only. Strip it
   at the boundary together with the AI-only tripwire's expectation (#254 D2) if the owner wants the field service-owned
   on every path.
3. `applyLocationGroundingWarning` still skips `LOCATION_NOT_GROUNDED` by the result's `operationClass` label
   (`:2440-2441`). It is reached with an AI label only after `OPERATION_DIVERGENCE`, or on an AI-only result the
   backstop holds, so it has no dispatch effect today (#254 D3). The same label-keyed skip exists in
   `intent-reasoning-summary.ts:302` (non-gating, #280 follow-up).
4. `evaluateDispatchGate` reads `inScope` from the result (`:4321`). Harmless while every catalogue operation is in
   scope; recompute from the catalogue if an out-of-scope operation is ever added.
5. The M4 gate (`:4544-4546`) looks for `intentId`, `draftId` and `specId` but not `id`, which `checkTarget` keeps and the
   dispatcher reads (`TARGET_ID_KEYS`). An AI `getIntent` with `target: { id }` is asked for an id it supplied. That is
   the stricter direction (probe: `TARGET_ID_REQUIRED`, `ready: false`), and the AI-only backstop holds such a result anyway.
6. **A specification activation (`authorSpecDraft`) on the AI-only path.** `applySubmitOverrideWarning` runs before
   `applySpecActivationBody` replaces the body with `{ lifecycleStatus: 'ACTIVE' }` (`:4415`, `:4424`; the order is
   load-bearing, `own-spec-activation-body-in-resolve-intent` D2). So the wording follows the AI body's `submit`, and for
   an activation neither wording describes the returned body, which carries no `submit`: "forcing Acknowledged" was
   already untrue there, and "this request body has submit:false" is untrue too. Pinned as a characterisation in
   `intent-resolution-spec-activation-body.test.ts`. Whether the warning belongs on an activation at all is that
   change's Open Question 3; not decided here.
