## Context

See proposal.md for why. Current behaviour, all at `main` = `bfa91354` (line numbers move once the change lands).
Every research claim in the task was re-checked against the code; each is marked VERIFIED or refined below.

**How an unresolved result with a complete operation reaches the gate**

- The AI's parsed JSON is the result object on every AI path. `doIntentResolution` parses it
  (`src/tools/intent-resolution.ts:2284`), passes it through `validateAIResolvedResult` (`:2288`) and hands the
  returned object to the merge (`:2306`). `validateAIResolvedResult` drops an `operation` object only when its
  three required fields are not of the right type (`:568-576`); it returns an unresolved AI result as it is
  (`:595`). It never looks at `refinementNeeded` or `ambiguous`. VERIFIED.
- Both-failed branch (`:1767-1822`): regex's operation is borrowed only when the AI omitted its own (`:1814`); the
  AI's complete operation, `resolved: false` and (when regex set it) the backfilled `refinementNeeded` come back
  as they are (`:1800-1812`, `:1822`). Pinned as intended behaviour by
  `tests/unit/tools/intent-resolution-merge.test.ts:165-176` ("does not overwrite an operation AI already
  classified when both fail"). VERIFIED.
- Ambiguity hard-block branch (`:1687-1757`): the detecting side's result is returned with `ambiguous`,
  `refinementNeeded` set and `resolved = false` (`:1693-1695`); regex's operation is borrowed only when the chosen
  result has none (`:1722`). VERIFIED.
- `isDispatchable` (`:3996-4001`, declared with `opClass` and `isReadOrDestructive` at `:3984-3986`) is
  `inScope && reason === 'defined' && opClass in {create, conditional, read, destructive} &&
  (isReadOrDestructive || resolved) && !hasGatingWarning`. For read and destructive it never reads `resolved`,
  `refinementNeeded` or `ambiguous`; `opClass` is `gatedResult.operation.operationClass`, the AI's own label. The
  comment at `:3978-3983` justifies the exemption ("no body, just a target id, already validated above"). VERIFIED.
- The `TARGET_ID_REQUIRED` gate (`:3957-3970`) only tests that a target id is present (`:3962-3964`), not where it
  came from, and it too keys on the label (`:3960`). VERIFIED.
- No other gate sees the shape. `applyAiOnlyProvenanceWarning` returns when `!result.resolved` (`:2064`);
  `applyLocationGroundingWarning` returns when `!resolved` (`:2014`) and for a read or destructive label (`:2027`).
  VERIFIED.
- The read branch (`:4003-4006`) gives `ready: true` with no token on the label alone; every other eligible result
  gets a token signed over `buildConfirmationBody` (`:4009-4018`). VERIFIED.
- The dispatch tool trusts the resolve result: `!dispatch.ready && !dryRun && !override` is refused
  (`dispatch-intent.ts:263`); the token requirement comes from the catalogue class
  (`:313-326`); the token is verified against `resolveResult.dispatch.confirmationBody` (`:336-338`, `:372`); the
  request is built from `resolveResult.operation.target` (`:391-395`). VERIFIED.

**Reproduction (before any source change).** The new unit file drives the real `handleResolveIntentTool` (stubbed AI
tool loop, mock KB, real regex path). Four operation shapes (a complete `deleteIntent` with a target id the user
never typed; a complete `getIntent` likewise; a `createIntent` the AI labelled `destructive` with an AI-written
`requestBody`; a `deleteIntent` labelled `read`) times four unresolved AI variants (`resolved: false` with no
errors, with a non-infrastructure error, with `refinementNeeded: true`, with `ambiguous: true`) times three request
texts on which the deterministic path fails (no verb; both a create and a delete verb; a read with no id) gave 48
cases; all 48 returned `dispatch.ready: true`, with `resolved: false` and `refinementNeeded: true` on every one (the
merge backfills it from regex), a signed token with a `DELETE` or `POST` confirmation body for the destructive and
the create shapes and no token for the read shapes.

**Class label versus catalogue.** The classifier derives class, service and scope from the catalogue
(`operation-classifier.ts:144-162`), so a deterministic operation never disagrees with it. The AI's operation is
validated only for types (`:568-576`); its `operationClass` is free text of the AI's choosing. `dispatchIntent`
already decides the confirmation requirement from the catalogue and only logs a mismatch
(`dispatch-intent.ts:313-326`; capability `dispatch-confirmation-gate`). The resolve-side gate is the one place
that still trusts the label.

## Goals / Non-Goals

**Goals:**
- A result that is unresolved, needs refinement or is ambiguous is never `dispatch.ready: true`, whatever its
  operation class and whatever the AI wrote, and carries no confirmation token or confirmation body.
- The class that decides the gate and the token branch is the catalogue's.
- No legitimate flow regresses: regex-only delete or get with an id, an honest resolved create, a list.
- The change is strictly narrowing: it cannot make a withheld result ready or change whether a ready result carries
  a token.

**Non-Goals:**
- Recomputing `inScope` from the catalogue (every catalogue entry is `x-in-scope: true`; a later change depends on
  this one landing first). `inScope` and `reason: "defined"` are evaluated exactly as before.
- Any change to the merge, to `validateAIResolvedResult`, to a prompt, to `dispatchIntent`, to the confirmation
  token, to the AI-only provenance backstop or to the location grounding gate.
- Closing the target-id provenance gap or the `override:true` bypass (follow-ups, Open Questions).

## Decisions

### D1. The rule: resolved, not refinementNeeded, not ambiguous, for every class

A result is dispatch-ready only if `resolved` is truthy and `refinementNeeded` and `ambiguous` are falsy, in
addition to the existing `inScope`, `reason: "defined"` and no-gating-warning conditions. The flags are tested for
truthiness exactly as `resolved` already is (the AI's JSON is not schema-validated, so a truthy non-boolean must
count; fail closed).

Why all three. `resolved: false` alone would already close the reproduced shape. `refinementNeeded` and `ambiguous`
are the explicit "ask the user" signals; a result that says both `resolved: true` and `refinementNeeded: true` is
self-contradictory and must not dispatch. They add no legitimate-flow risk (D6).

The `ambiguous` term is defence in depth. In every reachable merge shape an ambiguous result is already
`resolved: false` (`:1693-1695`, regex's `buildRefinementResult` at `:3412-3425`) or carries the gating
`DOMAIN_AMBIGUITY_DIVERGENCE` warning (`:1678-1683`), or the earlier candidates branch has already set
`dispatch.ready = false` (`:3892-3905`). Only a direct predicate test can pin it on its own (D5).

### D2. The class is the catalogue's; a label that disagrees withholds; an uncatalogued operation is never ready

The gate computes `getOperationMeta(operation.operation)?.safetyClass` (already imported, `:30`).

1. No catalogue entry: not dispatchable (`OPERATION_NOT_CATALOGUED`). This covers the `unknown` sentinel and any
   free-text operation name the AI invents (`dispatchOperation` already refuses one,
   `operation-dispatcher.ts:114-123`).
2. The catalogue class must be one of `create`, `conditional`, `read`, `destructive`.
3. The read-versus-token branch keys on the catalogue class: only a catalogue `read` is ready with no token.
4. The result's own `operationClass` must equal the catalogue class, otherwise the result is withheld
   (`OPERATION_CLASS_MISMATCH`).

Why (4), which the task did not ask for. Ignoring the label is not enough on its own. Probing the pre-change code
showed an AI-only resolved result whose deterministic classification is a read (so the AI-only hold exempts it on
its label) with `createIntent` labelled `read`: `ready: true` with no token before this change. With the class
taken from the catalogue and the label ignored, that result would become `ready: true` WITH a signed token for a
POST carrying an AI-written body, so the change would have turned a result that needed an override into one that
does not. With (4) the invariant is exact: every result the new gate accepts has label == catalogue class, hence
the old gate accepted it too (label in the dispatchable set, resolved true, no gating warning) and issued or
withheld the token the same way. The change only withholds. No legitimate flow carries a mismatch: the classifier's
class comes from the catalogue, and a both-resolved merge takes regex's operation as authoritative (`:1950-1961`)
or flags `OPERATION_DIVERGENCE`; a mismatch can only survive on an AI-only result.

A consequence worth stating: because label == catalogue class whenever the gate accepts a result, branching the read
case on the label instead of the catalogue class is indistinguishable by any test (an equivalent mutant). The two
decisions are kept separate in code anyway (the branch reads the catalogue class returned by the gate) so the
intent is explicit. The mutation checks that bite are "drop the mismatch term" and "drop the catalogue lookup".

Alternatives considered for the label:
- *Ignore the label, use the catalogue class only* (the literal task text). Rejected for the widening above.
- *Rewrite `operation.operationClass` on the result to the catalogue class.* Changes a response field's value
  (not its shape) and hides the disagreement from the caller; the audit row would record a value the AI never
  produced. Rejected for this change; can be revisited with the follow-ups.
- *Keep the label (status quo).* The hole.

### D3. `inScope` and `reason` are unchanged

`gatedResult.operation.inScope` stays the AI-or-classifier supplied value. Recomputing it from the catalogue is the
next change and depends on this one.

### D4. One exported pure function carries the decision

`evaluateDispatchGate(result): { dispatchable, catalogueClass?, withheld? }` replaces the inline expression. The
handler calls it once and branches on `dispatchable` and `catalogueClass`. `withheld` is set only for the three
reasons this change adds (`OPERATION_NOT_CATALOGUED`, `RESULT_NOT_SETTLED`, `OPERATION_CLASS_MISMATCH`) and is
used only for the log line (D7). Checks run in this order: scope and `reason`, catalogue entry, class set, settled,
label equals class, gating warnings; the first failing check decides `withheld`. A pure exported function lets the
tests flip each term on its own, including `ambiguous`, which no handler-level input can isolate (D1). The
function does not export or change `DISPATCH_GATING_WARNING_REASONS`.

### D5. Test strategy

New file `tests/unit/tools/intent-resolution-fail-closed-dispatch-gate.test.ts`, three layers:

- Handler level (`handleResolveIntentTool`, harness of the AI-only tripwire): the 48-case matrix above must be
  withheld (no `ready`, no token, no confirmation body); the AI-only resolved mislabelled shapes (delete labelled
  read, create labelled read, create labelled destructive, deterministic classification read) are withheld; a
  self-contradictory AI answer (`resolved: true`, `refinementNeeded: true`) is withheld even when regex resolved;
  the withheld decision is logged once with exactly the fixed keys. Negative controls that must stay as today:
  regex-only delete with an id (token over a `DELETE` body), regex-only get with an id (ready, no token), regex-only
  list, delete with an id when the AI path fails (regex result is used), both paths resolving a delete and a get, an
  honest resolved create.
- Dispatch level (`handleDispatchIntentTool`, `fetch` stubbed): the withheld unresolved result, with and without a
  caller-made-up token, is refused with `DISPATCH_NOT_READY` and no HTTP call is made; the regex-only delete still
  dispatches with its own token (control).
- Predicate level (`evaluateDispatchGate`): each term on its own for each of the four classes, truthiness of the
  flags, the label/catalogue rules, the uncatalogued operation, and the narrowing property over every
  (operation, label) pair of the honest set.

The dispatch tripwire `intent-resolution-ai-only-dispatch-gate.test.ts` is not edited except to extend return paths
R3b and R5 with an AI operation object and an assertion on readiness (merge level through `evaluateDispatchGate`, and
through the handler for the same two shapes).

Mutation checks (each reverted afterwards, each required to fail at least one test): drop the `resolved` term, the
`ambiguous` term, the `refinementNeeded` term, the label-equals-class term, the catalogue lookup (use the AI's label
for the gate), and switch the read branch to the label. The last is an equivalent mutant (D2); its result is
reported as such.

### D6. No legitimate flow regresses (evidence)

Claim A, "the deterministic path always returns `resolved: true` for a destructive or read classification that
carries a target id": VERIFIED. `intentRegexResolution` returns `{ resolved: true, ... }` for any destructive
classification (`:3323-3325`) and for a read with a target id or `listIntents` (`:3326-3330`), before any KB search
or location gate. The earlier returns cannot carry such a class: the missing intent (`:3264`) and the
under-5-characters guard (`:3273-3277`; `classifyOperation` returns `unknown` below 5 characters). The result of
that call is not modified afterwards on any path that dispatches: the AI-rejected and AI-failed fall-backs return
it with a non-gating `AI_PATH_FAILED` warning (`:2240-2255`, `:2270-2281`); the "only regex succeeded" merge branch returns it
(`:1850-1860`); a both-resolved merge replaces the AI's operation with it (`:1950-1961`); the post-resolution
location gate re-runs it (`:3729-3759`). The reads with no id that fall through (`getIntent`, requiresTarget true
in the catalogue) are blocked by `TARGET_ID_REQUIRED` whatever `resolved` is.

Claim B, "`resolved: true` with `refinementNeeded: true` does not occur in legitimate flows": VERIFIED.
`refinementNeeded: true` is only ever written on a `resolved: false` result: `buildRefinementResult`
(`:660-666`), the regex failure returns (`:3200`, `:3208`, `:3477`, `:3522`, `:3634`, `:3641`), the merge
hard-block (`:1693-1695`) and the both-failed backfill onto an unresolved AI result (`:1800-1806`). The AI prompt
pairs the two flags the same way (`prompts/intent-resolution.md:44`, `:53-54`, `:284`, `:361-367`). Only an AI that
writes both on its own can produce the contradiction. `ambiguous: true` with `resolved: true` occurs only in the
PRD #68 branch, which always adds the gating `DOMAIN_AMBIGUITY_DIVERGENCE` (`:1613-1683`), so those results were
already withheld.

Existing unit tests: the blast-radius sweep (tasks 2.4) runs every file that touches the gate. Existing
integration tests: none asserts `dispatch.ready: true` for a result that is unresolved, refinement-needing or
ambiguous. The ones that assert `ready: true` for a read do so under `result.resolved` and use both-path results:
`tests/integration/tools/intent-edge-cases-2.test.ts:177-198` (guarded by `result?.resolved && reason === 'defined'`)
and the frozen `show me all active surgical slices in Sydney` evidence in
`intent-resolution-reasoning-summary.test.ts:25-29` (5/5 no warnings, `listIntents`, both paths). The no-id read and
delete assertions are `not ready` (`intent-resolution-6.test.ts:28-52`, `intent-edge-cases-2.test.ts:200-218`) and
the create/delete-verb one is `ready: false` (`intent-edge-cases-1.test.ts:402-408`); a narrowing cannot flip a
`false`. `dispatch-class-trust.test.ts` posts hand-built results straight to dispatch and never resolves. The
create assertions are for resolved results with a matching label.

### D7. A content-free log line for a withheld decision

One `info` line, `Dispatch withheld by the fail-closed gate`, when `withheld` is set:
`{ requestId, withheld, catalogueClass, resolved, refinementNeeded, ambiguous }`, where `withheld` is one of three
fixed strings, `catalogueClass` is a catalogue value or `absent`, and the flags are booleans. It carries nothing
from the query or the AI: no operation name (an AI string), id, label, message or guidance.

## Alternatives for the whole change

- **(a) Fail closed at the final gate (chosen by the owner).** One predicate covers every merge shape, including
  ones nobody has traced, and needs no knowledge of which branch produced the result.
- **(b) Take the operation from the deterministic path in the both-failed and ambiguity branches.** Removes the
  AI's complete operation from an unresolved result at the source. Follow-up: it leaves the final gate open for any
  other branch that keeps an AI operation, it changes `operation` in the response for callers that read it, and the
  merge test at `intent-resolution-merge.test.ts:165-176` pins the opposite on purpose. Also the route to closing
  the AI-only resolved read/destructive family (Open Questions 3).
- **(c) Require the target id to equal the one the deterministic classifier extracts from the text.** Closes the
  made-up-id family for resolved results too. Follow-up: needs a rule for text with no id (the classifier returns
  none; a legitimate "delete my draft" must renegotiate, not match) and changes `TARGET_ID_REQUIRED` semantics.
- **(d) Build the dispatch request from the signed confirmation body instead of `operation.target`.** Closes the
  token-versus-target gap in Open Questions 2. Follow-up: it changes `dispatchIntent`, whose contract is its own
  capability (`dispatch-confirmation-gate`).

(b)-(d) are recorded as follow-ups, not part of this PR.

## Risks / Trade-offs

- [A legitimate flow produces `resolved: false`, `refinementNeeded` or `ambiguous` together with an intended
  dispatch] -> Verified against the code (D6); controls pinned (D5); the existing integration jobs in CI are the
  regression evidence (none can be run locally).
- [A real AI labels an honest read or destructive operation with a different class and is now withheld] -> A
  both-resolved result takes regex's operation, so the label is irrelevant there; a mismatch can only matter on an
  AI-only read/destructive result, which needs regex to fail while classifying it read or destructive; the decision
  is logged (`OPERATION_CLASS_MISMATCH`) and a caller can pass `override:true`.
- [`override:true` still dispatches a withheld unresolved result] -> Unchanged here (Open Questions 1). The
  override rules live in `dispatchIntent` and are their own requirement ("Dry-run, override and readiness behaviour
  are unchanged").
- [The AI-only resolved read/destructive shape keeps a fabricated id] -> Unchanged here and recorded (Open
  Questions 3); not asserted by any test in either direction.
- [The catalogue file is unreadable] -> `getOperationMeta` throws as it already does for classification; the
  handler's existing catch returns `resolved: false` (`:4047-4052`). No new failure mode.
- [Log volume] -> One short line per withheld result that reaches the final gate; it replaces nothing and adds no
  content.

## Migration / rollback

No migration: no stored data, schema, REST shape or prompt changes. Rollback is a revert of the commit. A caller that
relied on `dispatch.ready: true` beside `resolved: false` (never a documented flow) now gets `ready: false`.

## Open Questions

1. **`override:true` bypass.** `dispatchIntent` accepts a not-ready result with `override:true` unless its operation
   confidence is 0.0 or it has candidates (`dispatch-intent.ts:233-259`, `:263`), then issues a fresh token and
   proceeds. It cannot tell why `ready` is false, so a result withheld by this change as unresolved is still
   dispatchable by a caller that overrides. Should the override be rejected for `resolved: false`,
   `refinementNeeded` or `ambiguous`? That is a change to the `dispatch-confirmation-gate` requirement "Dry-run,
   override and readiness behaviour are unchanged" and to the documented override UX; a separate change.
2. **Token versus target.** Confirmed by execution (a scratch test, not kept): `dispatchIntent` verifies the token
   against the `dispatch.confirmationBody` the caller posts back (`:336-338`, `:372`) while the HTTP request is
   built from `operation.target` and `requestBody` (`:391-395`); nothing compares the two. A caller that posts a
   validly signed token and confirmation body for target A with `operation.target` edited to B gets `DELETE` on B.
   Not fixed here; alternative (d).
3. **Resolved AI-only read/destructive results.** Probed on the pre-change code and left unchanged by this change:
   when the deterministic path classifies the text as a read or destructive and fails (a read with no id), an AI-only
   `resolved: true` `deleteIntent` with an honest `destructive` label and an id the user never typed is
   `ready: true` with a signed token, because the AI-only hold exempts a result whose label and deterministic class
   are both read or destructive (`:2064-2069`) and the `TARGET_ID_REQUIRED` gate only checks that an id is present
   (`:3957-3970`). This contradicts the premise that a resolved AI answer is held back in every traced shape. The AI-only
   hold also reads the label, not the catalogue class, so a `createIntent` the AI labels `destructive` in that same
   shape is ready with a token too. Alternatives (b) and (c), and moving the hold's class to the catalogue, close
   it; the owner should schedule them.
4. **`TARGET_ID_REQUIRED` keys on the label** (`:3960`). A `deleteIntent` the AI labels `create`, with no target,
   skips the renegotiation and now reaches the final gate, where it is withheld as a class mismatch without the
   renegotiation guidance. Moving that gate to the catalogue class would restore the guidance; left for the change
   that recomputes `inScope`.
