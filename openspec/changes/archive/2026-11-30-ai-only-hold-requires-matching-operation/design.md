## Context

See proposal.md for why. Current behaviour, all at `main` = `0fd035f4` (line numbers in `src/tools/intent-resolution.ts`
unless a file is named; they move once the change lands). Every claim below was checked against the code and, where
marked EXECUTED, by running the real handler (`handleResolveIntentTool`) with a stubbed AI tool loop and a mock knowledge
base before any source edit.

**The hold.** `applyAiOnlyProvenanceWarning` (`:2057-2084`) is the last step of the exported merge wrapper
`mergeAIandRegexResults` (`:2086-2099`, the call is at `:2098`). It returns unless the merged result is `resolved`, an AI
result exists and the deterministic result is not `resolved` (`:2064`). It then reads the result's own
`operation.operationClass` and the deterministic result's `operation.operationClass` (`:2065-2066`), both plain label
strings, and returns when each is `read` or `destructive` (`:2067-2068`). It also returns when a dispatch-gating warning
is already present (`:2069`). Otherwise it adds `AI_ONLY_UNCORROBORATED` (`:2070-2077`) and logs the two labels
(`:2078-2083`). VERIFIED.

**Why nothing else catches the exempt shape.**
- The AI-only merge branch returns the AI's result as it is, borrowing the deterministic operation only when the AI
  omitted its own (`:1825-1848`; the borrow is `:1827-1834`). The AI's `operation`, including its `target`, is kept.
  VERIFIED.
- `applyLocationGroundingWarning` returns for a `read` or `destructive` label (`:2027`), so the usual
  `LOCATION_NOT_GROUNDED` does not fire. VERIFIED.
- `validateAIResolvedResult` waives the required create body for an AI label of `destructive`, or `read` with a target
  id or `listIntents` (`:635-643`). VERIFIED.
- The `TARGET_ID_REQUIRED` gate (`:4020-4033`) keys on the result's label (`:4023`) and only tests that an id is present
  (`:4025-4027`), not where it came from. VERIFIED.
- The final gate `evaluateDispatchGate` (`:3841-3859`) takes the class from the catalogue and withholds a label that
  disagrees (`:3852`), so a `createIntent` the AI labels `destructive` or `read` is already `dispatch.ready: false`; but a
  `deleteIntent` with a `destructive` label and an id equals its catalogue class, and nothing else withholds it.
  VERIFIED.

**What reaches the exemption through the real deterministic path.** `intentRegexResolution` classifies once
(`:3271`) and attaches that classification to every result it returns. For a `destructive` classification it returns
`resolved: true` at once (`:3323-3325`); for a `read` that carries a target id, or is `listIntents`, it also returns
`resolved: true` (`:3326-3330`). Only a `read` with no id and not a list (operation `getIntent`) falls through to the
knowledge-base pipeline (`:3333` on), where it can fail (`LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND`, ...). So the only
deterministic classification that is both read/destructive and unresolved is a `getIntent` with no target id. The
classifier produces `getIntent` for a read verb with none of the plural or "my" words and no id-like token
(`operation-classifier.ts:277-281`, `PLURAL_OR_ALL` at `:170`, id extraction at `:186-196`, which accepts only a token with
a digit or a known id prefix) and derives class, service and scope from the catalogue (`make`, `:144-162`), so a
deterministic label always equals its catalogue class. Two consequences: a failing destructive classification, and a
failing read that carries an id, cannot be produced through the handler (the tests build them by hand and say so); and
in every real case where the hold decides, the deterministic classification extracted NO id. EXECUTED on the real
classifier: `show me the status of the old gateway`, `what is the weather in London today` and `show the load balancer`
all classify as `getIntent`, `read`, no id; against the test knowledge base the deterministic path fails on them
(`LOCATION_NOT_PROVIDED` for the first and third, `SPEC_NOT_FOUND` for the second).

**The both-resolved merge already drops a fabricated target.** When both paths resolve and agree on the operation (or on
a read/destructive class), the AI's operation is replaced wholesale by the deterministic one (`:1952-1962`, replacement at
`:1956`), so an AI target never survives; when they disagree the result carries `OPERATION_DIVERGENCE`
(`:1975-1990`) and is gated. The fabricated-target shape therefore exists only on the AI-only branch.

**Reproduction before any source edit (EXECUTED).** Three request texts (the two above and `show the load balancer`) times
six AI answers, through the real handler, with the deterministic path failing:
- `deleteIntent`, label `destructive`, id the text does not contain: `resolved: true`, `dispatch.ready: true`, a signed
  token over a `DELETE` confirmation body; warnings `[DETERMINISTIC_PATH_FAILED]` only. 3 of 3 texts.
- `getIntent` with an id the text does not contain: `ready: true`, no token (a read). 3 of 3.
- `listIntents`: `ready: true`, no token. 3 of 3.
- `createIntent` labelled `destructive`, and labelled `read`: `ready: false` (the final gate's class-mismatch check, change
  `fail-closed-dispatch-gate-on-unresolved-result`), with warnings `[DETERMINISTIC_PATH_FAILED]` and no
  `AI_ONLY_UNCORROBORATED`. 3 of 3 each.
- `getIntent` with no id: `ready: false`, `renegotiationReason: TARGET_ID_REQUIRED`. 3 of 3.

## Goals / Non-Goals

**Goals:**
- The AI-only exemption applies only when the AI result and the deterministic result genuinely agree: the same catalogued
  operation, a catalogue class of `read` or `destructive`, and no target id that the deterministic classification did not
  extract.
- Every class used by the decision is the catalogue's class of the named operation; a label the catalogue does not confirm
  never helps a result.
- The change is strictly narrowing: it can only add `AI_ONLY_UNCORROBORATED`, never remove it. No legitimate pinned flow
  regresses (D7).

**Non-Goals:**
- Any change to `dispatch-intent.ts`, the final gate, `TARGET_ID_REQUIRED`, `DISPATCH_GATING_WARNING_REASONS`, a schema, a
  prompt, the confirmation token or the audit table.
- Closing the `override:true` bypass, the token-versus-target gap, or the both-resolved divergence path (Open Questions).
- Dropping an AI-supplied target in the AI-only branch (D5).

## Decisions

### D1. The rule

The result is exempt from the hold only when all of the following hold; otherwise the hold fires as it does today.

1. Both operations exist (`result.operation` and `regexResult.operation`; an absent deterministic classification still fails
   closed, as before).
2. Each operation's class is `read` or `destructive`, where the class is the catalogue's class of its name and the
   operation is in the catalogue (D2).
3. The two operation names are equal.
4. Every target id the result carries equals the deterministic classification's id under the same key (D3).

`getIntent` therefore does not corroborate `deleteIntent`, `deleteIntent` does not corroborate `getIntent`, and `getIntent`
does not corroborate `listIntents`. One small module-private helper carries the decision; `applyAiOnlyProvenanceWarning`
calls it where it today compares two labels, and everything after it (the gating-warning check, the message, the
`dispatchWithheldSentence`, `pushWarning`, the log) is unchanged.

### D2. Classes come from the catalogue; a label the catalogue does not confirm is not trusted

The class of an operation is `getOperationMeta(operation.operation)?.safetyClass` (already imported, `:30`). An operation
the catalogue does not contain, the `unknown` sentinel and any free-text name the AI invents included, has no class and is
never exempt.

The task text asks for the class to be the catalogue's. Taking only the catalogue class would let one new result through:
a name both sides agree on with a label that disagrees with the catalogue (for example `getIntent` labelled `create`,
deterministic `getIntent`). Today that result is held, because its label is not read/destructive. To keep the change
strictly narrowing (the same property `fail-closed-dispatch-gate-on-unresolved-result` D2 kept for the final gate), each
side's `operationClass` label must also equal the catalogue class. The label is therefore only ever used to deny, never to
grant, so no AI-written text can make a result exempt. A real deterministic operation always satisfies it (its class is
derived from the catalogue), so the term only matters for the AI side and for hand-built results.

Alternatives for the label:
- *Catalogue class only (the literal task text).* Widens for a name-equal result with a lying label; that result is then
  still withheld by the final gate's class-mismatch check, but it would lose its `AI_ONLY_UNCORROBORATED`. Rejected: a
  hardening change should not remove a warning anywhere.
- *Keep the label for the result side (status quo).* The defect.

### D3. A target id the AI carries must be one the deterministic classification extracted

For each key the dispatch layer can read a target id from, a non-empty value on the result's target must equal, by strict
equality, the value the deterministic classification holds for the same key. The keys are `id`, `draftId`, `intentId` and
`specId`: `dispatchIntent` passes `resolveResult.operation.target` whole (`dispatch-intent.ts:395`) and `dispatchOperation`
takes `target.id || target.draftId || target.intentId || target.specId` as the id of every read, conditional and destructive
operation (`operation-dispatcher.ts:126`, then `dispatchRead`/`dispatchConditional`/`dispatchDestructive`), so an AI id under
any of the four can end up in the request path. `OperationTarget` (`operation-classifier.ts`) declares only the last three; the
dispatcher's own parameter type adds `id`, and the deterministic classifier never sets it, so an AI `id` is never corroborated.
(The first version of this change compared only the three declared fields; the cross-agent review of the PR, CR-001, pointed out
that the dispatcher's precedence is wider.) An id carried when none was extracted, a different id, an id under a different field and a non-string id are all
uncorroborated. An id the deterministic classification extracted and the AI omitted is not a disagreement: the result then
has no id and `TARGET_ID_REQUIRED` handles it as today.

Reachability. As shown above, every real exempt candidate has NO extracted id (a failing read has none; a destructive
classification never fails), so in production this term reduces to "the AI carries no id", and the "equal id" branch is
reachable only through hand-built results. It is kept because the owner's rule states it and because it is the only form of
the rule that stays correct if the deterministic path ever fails on a text that does carry an id.

The deterministic classifier stores the id of `delete draft 123` under `target.intentId` (`operation-classifier.ts:247-250`),
although the dispatcher would read a `draftId` as well; comparing per key (not "any id equals any id") is the strict reading and
costs nothing: an id the AI puts under a different key than the one the classifier used is uncorroborated.

### D4. The hold's log line names catalogue classes, not labels

The log line keeps its message and its four keys (`requestId`, `deterministicReason`, `resultOperationClass`,
`deterministicOperationClass`). The two class values become the catalogue's class of each operation, or `absent` when the
operation is missing or not in the catalogue (the same convention as the final gate's `Dispatch withheld by the fail-closed
gate` line, `:4051-4060`). Before, they were the `operationClass` strings from the result and from the deterministic result,
and the first is a string the AI wrote, so it reached a log. Every value the existing tests pin is unchanged (those labels
equal the catalogue class); a label that disagrees now logs the catalogue class instead.

### D5. The AI-only branch keeps an AI-supplied target (decision, not built)

The task asks whether the AI-only branch should drop an AI `target` that the deterministic path did not extract, the way
the both-resolved merge drops a fabricated target by replacing the AI's operation (`:1952-1962`).

Decision: no, not in this change. With D1 to D3 in place, every AI-only read or destructive result that carries an id the
deterministic classification did not extract carries `AI_ONLY_UNCORROBORATED`, so it is `dispatch.ready: false` with no
token, which is the invariant. Dropping the target as well would (a) change the `operation` the caller sees on a result
that is otherwise reported as the AI's, (b) make `TARGET_ID_REQUIRED` fire and ask for an id the user already "gave" the AI
path, hiding that the AI invented one, and (c) change `override:true` behaviour: today a caller that overrides a held
AI-only result dispatches what the AI resolved, with the warning as the notice; dropping the target would turn that into a
renegotiation. That is a decision about the override contract, which belongs with the `override:true` follow-up (Open
Questions 1), not with the hold. EXECUTED: the held result keeps the AI's id, a plain dispatch is refused
(`DISPATCH_NOT_READY`) and no HTTP call is made; `override:true` is still accepted, as for every held result.

### D6. Test strategy

New file `tests/unit/tools/intent-resolution-ai-only-hold-operation-match.test.ts`, three layers.

- Handler level (`handleResolveIntentTool`, real regex path, stubbed AI, harness shared with the other gate tests): two real
  read texts on which the deterministic path fails, times five AI answers (the reported `deleteIntent` with an id the text
  does not contain; `createIntent` labelled `destructive`; `createIntent` labelled `read`; `getIntent` with an id;
  `listIntents`), each required to carry `AI_ONLY_UNCORROBORATED`, `dispatch.ready: false`, no token and no confirmation
  body; the unchanged message text and the content-free log line (catalogue classes, nothing from the query or the AI);
  the negative controls (an AI-only `getIntent` with no id stays exempt and is stopped by `TARGET_ID_REQUIRED`; the honest
  AI-only create keeps exactly `[DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED]`; both-resolved delete and get with the
  typed id stay ready; a both-resolved result where the AI names a different operation is held by `OPERATION_DIVERGENCE`
  and never reaches the hold; a regex-only delete stays ready).
- Dispatch level (`handleDispatchIntentTool`, `fetch` stubbed): the reported shape is refused with `DISPATCH_NOT_READY` and
  sends no request, with and without a made-up token; `override:true` still reaches `needs_confirmation` (an unchanged,
  recorded limitation).
- Merge level (`mergeAIandRegexResults`, hand-built results): a table of held rows (read versus destructive both ways,
  create labelled destructive or read, `getIntent` versus `listIntents`, differing and extra ids per key (`id`, `intentId`, `draftId`, `specId`), a non-string id,
  labels the catalogue does not confirm, an uncatalogued name, `unknown`) and a table of exempt rows (same operation, same
  or no ids, a list, the AI omitting its operation); and a narrowing property over every combination of seven names, five
  labels and four target shapes on each side: whenever the hold is not added, the OLD rule (both labels read or
  destructive) would also not have added it.

Existing tests, edited minimally: the tripwire `intent-resolution-ai-only-dispatch-gate.test.ts` moves its two mixed
exemption rows (`read`/`destructive` and `destructive`/`read`, `:886-887`) into its "not exempt, gated" matrix, because they
pinned the widening; its same-class rows and everything else are untouched. `intent-resolution-fail-closed-dispatch-gate.test.ts`
(`:185-210`) asserted as a precondition that an AI-only resolved mislabelled result carries only
`DETERMINISTIC_PATH_FAILED` ("the AI-only gate exempted it on the label"); the precondition now includes
`AI_ONLY_UNCORROBORATED`, and the assertion that the result is withheld is unchanged.

Mutation checks (each reverted afterwards, each required to fail at least one test): drop the name-equality term; drop the
id-provenance term; use the AI's label instead of the catalogue class for the result; drop the label-confirmed term; drop
the not-catalogued term. See tasks 3.x for the results; a mutant that no test can kill is reported with its reason, not
hidden.

### D7. No legitimate flow regresses (evidence)

*What the exemption legitimately serves.* The hold was added for AI-only WRITES (`harden-ai-only-dispatch-gate` D1): a
read or destructive operation carries no create body and no location, so the location gate cannot apply to it, and the
exemption exists so an AI-only read that the deterministic classification confirms is not held for a reason that cannot
apply. What the deterministic classification can confirm is its operation and the id it extracted from the text. Through
the real path that is a `getIntent` with no id. The legitimate AI-only read in that position is therefore a `getIntent`
with no id, which stays exempt (and is stopped from dispatching by `TARGET_ID_REQUIRED`, as before).

*Pinned flows that keep their behaviour.* The tripwire pins the exemption for the same class on both sides, with the same
operation name and the same id (`['read', 'read']` and `['destructive', 'destructive']`, `:885` and `:888`; the
merge-level pin at `:327-338`): all still exempt. The return-path pins, the ordinary AI-only result
(`[DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED]`), the asymmetric domain-ambiguity result, both-resolved results and
regex-only results are not reached by the changed code or are not read/destructive.

*Pinned rows that change, and why they must.* Two rows of the tripwire pin that a read result with a destructive
deterministic classification, and the reverse, are exempt (`:886-887`). They are the widening this change closes, and the
owner's scope says a read never corroborates a destructive operation. One precondition in
`intent-resolution-fail-closed-dispatch-gate.test.ts` (`:204-207`) pinned the exempt shape. Both are edited as described in D6
and reported.

*A consequence the owner should know.* `getIntent` no longer corroborates `listIntents`. A request that the deterministic
classifier reads as `getIntent` (a read verb with no plural or "my" word) and on which the deterministic path fails, which
the AI answers as `listIntents`, was exempt and is now held (`AI_ONLY_UNCORROBORATED`, `dispatch.ready: false`; a caller
can pass `override:true`). It is not pinned by any test, and the result is read-only, so the change is fail-closed rather
than unsafe; alternative (e) keeps it exempt. See Open Questions 1.

*Integration tests.* Grep of `tests/integration/` for `dispatch.ready`, `warnings`, `getIntent`, `listIntents`,
`deleteIntent`: no assertion flips. The `ready: true` assertions for a read
(`intent-edge-cases-2.test.ts:177-198`, guarded by `resolved` and a defined operation, and the frozen
`show me all active surgical slices in Sydney` evidence in `intent-resolution-reasoning-summary.test.ts:25-29`) use a list,
which the deterministic path resolves, so both paths resolve and the hold is not reached. The no-id read and delete
assertions are `not ready` (`intent-resolution-6.test.ts:28-52`, `intent-edge-cases-2.test.ts:200-218`), and a narrowing
cannot flip a `not ready`. `dispatch-class-trust.test.ts` posts hand-built results straight to dispatch and never resolves.
`intent-edge-cases-1.test.ts:189` asserts the hold is absent for the ordinary AI-only write, which the change does not touch.

## Alternatives for the whole change

- **(a) Operation-name equality only.** Closes the read versus destructive confusion and the create labelled destructive,
  but leaves the reported id shape open for a read: an AI `getIntent` with an id the user never typed, against a
  deterministic `getIntent` with none, would still be exempt (`ready: true`, a GET on an invented id). Rejected as
  incomplete.
- **(b) Name equality plus id provenance, classes from the catalogue (chosen; the owner's rule), with D2's label term.**
- **(c) Remove the exemption entirely, so every AI-only resolved result is held.** The smallest code. It flips the pinned
  same-class rows (`['read', 'read']`, `['destructive', 'destructive']`) and holds every AI-only `getIntent`, including the
  legitimate one with no id, so it adds a warning where nothing was wrong. Rejected: the owner scoped a tightening, and the
  pinned rows would have to be rewritten as "held".
- **(d) Move the check into the final gate.** `evaluateDispatchGate` sees only the merged result, not which merge branch
  produced it or what the deterministic classification was, so it cannot tell an AI-only result from a both-resolved one
  without a new field. The hold already has both inputs. Rejected.
- **(e) Names equal, or both operations are catalogue reads.** Keeps `getIntent`/`listIntents` exempt (D7), with the id rule
  still catching an invented id. It deviates from the owner's rule 1 ("the operation names must be equal") for a flow no
  test pins. Not chosen; recorded as Open Questions 1 so the owner can decide.

## Risks / Trade-offs

- [A legitimate AI-only read that names a different read operation than the deterministic classification is now held (D7)]
  -> Read-only, fail-closed, a caller can pass `override:true`, and no test or integration assertion pins it; alternative (e)
  is a one-term change if the owner wants it back.
- [An AI-only read or delete carrying an id the deterministic path could not extract is held although the AI read the id
  from the text correctly (for example an id shape `extractIdAfter` does not accept)] -> The deterministic classifier would
  also have no id for the request, so the result could not be corroborated either way; it carries the warning and a caller
  can override. A wider id extractor is a separate change.
- [A hand-built deterministic result whose label disagrees with the catalogue is now treated as not corroborating] -> The
  real classifier cannot produce one (D2); the term only denies.
- [The merge wrapper is called from other code paths] -> `mergeAIandRegexResults` has one production caller
  (`doIntentResolution`, `:2306`) and the tests; the changed code runs only when `regexResult.resolved` is false and an AI
  result exists, which is the hold's existing condition.
- [`override:true` still dispatches a held result] -> Unchanged here (Open Questions 2).
- [Another PR changes `src/tools/intent-resolution.ts` in a different region] -> The change is confined to
  `applyAiOnlyProvenanceWarning` and one helper beside it; `git merge origin/main` (never a rebase) before the PR and again
  before reporting.
- [Archive order] -> This change's delta modifies the requirement as it reads after
  `fail-closed-dispatch-gate-on-unresolved-result` was archived and synced (that change was still unarchived when this one was
  written; `#234` archived it and synced its delta into the main spec while this PR was open). The modified requirement was
  re-diffed against the synced main spec: it differs only in the exemption sentence, the warning condition, the log sentence and
  the scenarios listed in the delta, and keeps every other sentence and scenario.

## Migration / rollback

No migration: no stored data, schema, REST shape or prompt changes. Rollback is a revert of the commit. A caller that
relied on `dispatch.ready: true` for an AI-only read or delete the deterministic path did not corroborate (never a
documented flow) now gets `dispatch.ready: false` and one more warning.

## Open Questions

1. **`getIntent` versus `listIntents`.** Should two different catalogue reads corroborate each other when neither carries
   an id (alternative (e))? The owner's rule says names must be equal, so this change holds them. No test or integration
   assertion pins the other behaviour; the cost of choosing (e) later is one condition.
2. **`override:true` bypass.** `dispatchIntent` accepts a not-ready result with `override:true` (`dispatch-intent.ts:233-263`)
   and then issues a fresh token, so a caller that overrides a held AI-only delete with an invented id dispatches it. The
   warning's message says to confirm the result first; nothing enforces it. Whether an override should be refused for a
   result whose target id nothing corroborates is a change to the `dispatch-confirmation-gate` capability, not to this hold.
3. **Both-resolved divergence.** When both paths resolve and the operations differ, the AI's operation, with its target, is
   returned "as authoritative" and gated only by `OPERATION_DIVERGENCE` (`:1975-1990`). With `override:true` that is the same
   exposure as Open Questions 2. Not touched here.
4. **`TARGET_ID_REQUIRED` keys on the label** (`:4023`), not the catalogue class. Moving it is the follow-up that recomputes
   `inScope` (see the archived `fail-closed-dispatch-gate-on-unresolved-result` design, `openspec/changes/archive/2026-11-30-fail-closed-dispatch-gate-on-unresolved-result/design.md`, Open Questions 4).
5. **Should the AI-only branch drop an AI target the deterministic path did not extract?** Decided no (D5); revisit with
   Open Questions 2.
