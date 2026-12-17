## Context

See `proposal.md` for the motivation. Line numbers are at `HEAD f6da3ba2` and were re-read for this change.

**Where the AI's `operation` enters.** `validateAIResolvedResult` (`intent-resolution.ts:613`) is the one place the AI's parsed
JSON becomes a result. Its three-field check (`:651-660`) treats an object whose `operation` or `operationClass` is not a string,
or whose `inScope` is not a boolean, as absent: it logs `AI produced an incomplete operation object — treating as absent` with
the received types (#273 made it types only) and sets `operation: undefined`. #273's `checkAiOperationObject`
(`operation-classifier.ts:605`) then checks every field of a kept object (`:668-674`), #269's block the candidates (`:684-693`).
The read/destructive exemption after the `resolved` return (`:779-787`) reads the operation's catalogue class.

**Who reads "the AI wrote no operation".** Every reader is a `!aiResult.operation` (or `!chosen.operation`) test in the merge,
each filling in the deterministic operation:

| Merge path | Line | What it does with no AI operation |
|---|---|---|
| exactly one path ambiguous, the other confident | `:2061-2063` | the confident side's copy takes the deterministic operation |
| ambiguity hard block | `:2137-2139` | the chosen (ambiguous) side takes the deterministic operation |
| both failed | `:2229-2236` | the AI's failure takes the deterministic operation |
| only the AI resolved | `:2243-2250` | the AI's result takes the deterministic operation |
| both resolved | `:2328-2341` | the AI's result takes the deterministic operation and returns before the divergence check |

and the read/destructive exemption (`:779-787`), for which no operation means class `absent`, so a resolved read with no
create body fails as `INCOMPLETE_AI_RESPONSE`. Nothing else in `src/` decides on a missing AI operation (searched for
`aiResult.operation`, `chosen.operation` and `operation === undefined`; `intent-reasoning-summary.ts:373` reads the
deterministic rewrite's operation, not the AI's). These readers are still needed for an AI answer with no `operation` value at
all, which this change does not touch.

**Who reads the three fields of a kept object.** From #273's map: `operation` (name equality in the merge `:2319-2369`, the
catalogue class `:2363`, the AI-only corroboration, the handler's branches, the M4 `unknown` branch `:4505`, the gate,
`dispatchIntent`); `operationClass` (the gate's class check `:4335`, the corroboration, the location grounding exemption, the
reasoning summary); `inScope` (only the gate, `:4327`: `!operation?.inScope` withholds; the M4 target renegotiation already reads
the catalogue's scope, `:4547`). `checkAiOperationObject` already maps an `operation` that is not a catalogued name, and an
`operationClass` outside the vocabulary, to `unknown` whatever the type (`:621-626`), so after the three-field check stops
dropping the object, only `inScope` needs a rule.

## Finding: the issue on the unmodified code

The probe was a throwaway handler-level test through the real `handleResolveIntentTool` on the shared harness, reading the
response, the logger and, for each response, `dispatchIntent` called with its token (fetch stubbed, so a real dispatch shows
the request sent) and with `override: true, dryRun: true`. The AI's operation is the harness's `aiOperation` (confidence `0.5`,
reason `inferred`); "broken" is each of `operation`, `operationClass`, `inScope` missing, `42` (`"true"` for `inScope`) and
`null`: nine shapes. Every response satisfied the output schema (the three fields were never a schema failure, because the
object was dropped).

| AI answer | Both resolved, same operation (`createIntent`) | Both resolved, different (`submitExistingDraft` vs `createIntent`) | Only the AI resolved | Neither resolved |
|---|---|---|---|---|
| honest | ready, token; with the token: `POST /intentManagement/v5/intent` sent | held: `OPERATION_DIVERGENCE`, `TARGET_DRAFT_REQUIRED`; override dry run: `needs_renegotiation` | held: `DETERMINISTIC_PATH_FAILED`, `LOCATION_NOT_GROUNDED`; AI's `createIntent`/`inferred` | held; AI's `createIntent`/`inferred` |
| any of the nine broken shapes | ready, token, POST sent (as honest) | **ready, token, the deterministic `createIntent`; with the token: `POST /intentManagement/v5/intent` sent; override dry run builds the create** | held, as honest; the deterministic `createIntent`/`defined` | held, as honest; the deterministic `createIntent`/`defined` |
| `operation` is the string `"submitExistingDraft"` | - | **ready, token, `createIntent`, POST sent** | - | - |
| no `operation` value (control) | ready, token (as honest) | ready, token, `createIntent` (the merge's deliberate fallback) | held, deterministic operation | held, deterministic operation |

Reads (`show intent int-4821`; the deterministic path resolves `getIntent` with the id on its read fast path):

| AI answer | AI `getIntent int-4821` | AI `deleteIntent int-4821` |
|---|---|---|
| honest | ready (a read needs no token) | held: `OPERATION_DIVERGENCE` |
| `operation` `null`, `operationClass` `null`, `inScope` missing/`"true"`/`null` | ready, `AI_PATH_FAILED` added (the AI path failed as `INCOMPLETE_AI_RESPONSE`) | **ready `getIntent`, `AI_PATH_FAILED`**: the exemption saw no operation, the AI path failed, the deterministic read was returned |

The confirmed-live shape (`resolved: false`, `ambiguous: true`, `refinementNeeded: true`, `operation: { operation: null,
confidence: 0.5, reason: 'ambiguous', service: 'id-ms' }`): with the deterministic path resolved, `DOMAIN_AMBIGUITY_DIVERGENCE`,
held, the deterministic `createIntent` (the merge copies the confident deterministic side, so the AI's operation is not read);
with neither resolved, held, the deterministic `createIntent`. The same answer with an honest `unknown` operation: held,
`unknown`, override `UNKNOWN_OPERATION`.

Read with the issue:

1. The issue's case is real, on every one of the nine shapes and for a non-object `operation`: a held divergence becomes a
   dispatch-ready result for the operation the AI did not choose, and its token dispatches a real create.
2. The same fallback releases a hold on reads by a second route: the dropped object fails the read exemption, and the AI path's
   failure hands the result to the deterministic read.
3. On the paths that were already held, the decision does not change, but the AI's operation is replaced by the deterministic
   one.
4. An AI answer with no `operation` value behaves like the broken ones; it is the merge's explicit design and not in this issue.

## Goals / Non-Goals

**Goals**
- A broken `operation`, `operationClass` or `inScope` never makes the AI's operation absent; the divergence hold sees the AI's
  operation (or `unknown`) beside the deterministic one.
- The rule is #273's: the broken field gets the service's own value, in the one pass that already checks the object.
- No decision, readiness, token, warning or response changes for an honest answer (the same object, no new log line); every
  deterministic result is unchanged.
- No replacement makes a result dispatch-ready that the same answer, with the field as the prompt asks for, would not make
  ready.

**Non-Goals**
- An AI answer with no `operation` value at all (absent, `null`, `false`): the merge's "AI omitted operation classification"
  fallback is deliberate (the comment at `:2321-2327`), applies to an AI that expressed no classification, and is unchanged.
- An AI `inScope` that is a boolean but disagrees with the catalogue (`false` for an in-scope operation still withholds, as
  today; `true` is never trusted by the gate alone, which also needs `reason: 'defined'` and the catalogue's class).
- The `operation` value of a deterministic result, `normalizeAIOperation`, the output schemas, REST shapes, the merge's logic,
  the M4 block, the dispatch gate, `dispatchIntent`, and `fillPath` (#276).

## Decisions

**D1. Where: inside `checkAiOperationObject`, the one pass for the whole object; the three-field check only logs.**
`checkAiOperationObject` already decides `operation` and `operationClass` for every type (a non-string fails `isValidOperation`
and the vocabulary lookup). Adding `inScope` there puts the whole object's rule in one function, called once, before the
merge, on resolved and unresolved answers alike (the `resolved` return is later). `validateAIResolvedResult` keeps the
three-field type test only to write its warning, and no longer sets `operation: undefined`. Alternatives:
- (a) A second helper beside `checkAiOperationObject`, called before it, for the three fields. Rejected: two passes over one
  object, and the second's `operation`/`operationClass` rules would duplicate the first's.
- (b) Keep the drop for `resolved: false` answers only (the confirmed-live case was one). Rejected: two rules for one field;
  and on reads the drop releases a hold through the AI path's failure, which is decided before `resolved` matters.
- (c) Leave the drop and make the merge's fallbacks refuse the deterministic operation when the AI wrote a broken object.
  Rejected: the fallbacks would need to know why the operation is absent (a flag on the result), the read exemption would still
  fail the AI path, and the merge is shared with other work.
- The warning is kept (the brief, and #273's requirement on it): the received types say which of the three was broken, which
  `AI operation object checked` cannot (it records `operation` as replaced for a non-catalogued string too). Its suffix changes
  from `treating as absent`, which would be false, to `keeping it with the service's values`; its prefix, level and payload do
  not. No dashboard or alert in the repository matches it (searched); #273's test asserted the old text and follows.

**D2. A broken `operation` becomes `unknown`; a broken `operationClass` becomes `unknown`.** Already `checkAiOperationObject`'s
rules (#273 D3): `unknown` is never catalogued, so no reader can dispatch it, and a class outside the vocabulary must not pass
the class check a wrong label fails. Options for `operation`:

| Option | Both resolved, different | Both resolved, same | Only AI / neither | Reads (AI destructive vs deterministic read) |
|---|---|---|---|---|
| (a) Absent (today) | **released** (probe) | ready, as honest | the deterministic operation | **released** (probe) |
| (b) `unknown` | held (`unknown` differs; `OPERATION_DIVERGENCE`) | held (`unknown` differs) | `unknown`; held; the M4 block asks for an explicit action | the AI path fails as incomplete; the deterministic read is returned (as for an honest `unknown`) |
| (c) The deterministic operation | **released** (the merge sees agreement) | ready | the deterministic operation | **released** |

(b) is chosen. Where it differs from today it only withholds, and it decides as an honest `unknown` answer does. The reads
column is the one place (b) still returns a deterministic result: an AI answer whose operation is `unknown` and that carries no
create body is incomplete, exactly as an honest `unknown` or a non-catalogued name (#273) is; the AI expressed no operation, so
there is no AI disagreement to hold on.

**D3. A broken `inScope` becomes the catalogue's scope for the checked operation, `false` for one not catalogued.**

| Option | Value shown | Decisions |
|---|---|---|
| (a) Absent (today) | the deterministic object's | releases the divergence hold (probe) |
| (b) The catalogue's scope (`make()`'s rule) | true for every catalogued operation (all are in scope), false for `unknown` | held on divergence; elsewhere the decision of the honest answer |
| (c) Always `false` | `false`, also for an in-scope operation | held on divergence; stricter than honest on one path (below) |

`inScope` has one deciding reader, the gate's `!operation?.inScope` (`:4327`). The AI's object reaches the gate with its own
`inScope` only where the merge keeps it and nothing else withholds: both resolved with different operations (held by
`OPERATION_DIVERGENCE` whatever `inScope` is), only the AI resolved (a write is held by the provenance or grounding warning
whatever `inScope` is), neither resolved and the ambiguity paths (held as not settled). Both resolved with the same operation,
the deterministic object replaces the AI's (`:2370-2381`). So (b) and (c) differ in a decision only for an AI-only read or
destructive result that the deterministic classification corroborates (same catalogued operation, class and ids, the
deterministic path not resolved): (b) gives the honest answer's decision, dispatchable; (c) holds it. Today it is held too, but
by accident: the dropped object fails the read/destructive exemption (`:779-787`), the AI path fails as `INCOMPLETE_AI_RESPONSE`
and both paths have failed (review CR-001 corrected an earlier draft of this paragraph, which called (b) today's decision). The
row is not reachable through the handler today: the deterministic path resolves every destructive classification and every read
with an id, and its only failing read, one with no id, is sent to `TARGET_ID_REQUIRED` by the M4 block (the REACHABILITY note in
`intent-resolution-ai-only-hold-operation-match.test.ts`). (b) is chosen: it shows the true scope, it is the value the
classifier itself writes for the operation (`make()`, `operation-classifier.ts:154`), like #273's rule for `service`, and it
makes nothing ready that the honest answer does not; the one result it makes ready that today holds is one the honest answer
already makes ready, and holding it would only keep an accident of the drop. A merge-level test (hand-built, as the hold file
does) pins it. The asymmetry #273 D3 rejected for `operationClass` (a broken label passing a check a wrong label fails) does not
arise: an explicit `false` still withholds, and a broken `inScope` gets the decision the honest answer gets for the same
operation. `false` for an operation not catalogued (`unknown` included) is `make()`'s value and changes nothing (the gate
withholds an uncatalogued operation on its own).

**D4. A truthy `operation` value that is not an object is checked as an object with no fields.** Today a string, number,
array or `true` fails the three-field check and is dropped (the probe's string `"submitExistingDraft"` released the hold).
Checked as `{}`, it becomes `{ operation: 'unknown', operationClass: 'unknown', service: 'ic-ms', confidence: 0, inScope: false
}`: every field is the service's, and it holds like any broken name. Its characters are not iterated (a string is not read as an
object of indices). A falsy value (`null`, `false`, `0`, `''`) is "no operation", as every `!aiResult.operation` reader already
reads it (Non-Goals).

**D5. Logging.** No new line. The three-field warning keeps its level and `receivedTypes` payload (D1). `AI operation object
checked` records `inScope` like any other replaced field (`{ outcome: 'replaced', receivedType }`). Neither carries a value. An
honest object writes neither line.

**D6. Tests.**
- Handler-level, new file `tests/unit/tools/intent-resolution-operation-core-fields.test.ts` on the shared harness (imports
  `M4_PATHS`, `aiOperation`, `runCapturing`, `expectAiPathRan`, `expectSchemaValid` and `callsOf` from
  `operation-candidates-harness.ts`; no fixture copied): the nine shapes and the non-object on the four paths, each against the
  same path's honest decision; the divergence hold and `dispatchIntent` with no token (refused) and under `override: true,
  dryRun: true` (no create built); the read divergence; the confirmed-live shape; the warning (types only, new suffix); the
  honest answer and an absent operation unchanged.
- Helper-level rows in `tests/unit/tools/operation-object-check.test.ts`: `inScope` for each broken type against a catalogued
  and an uncatalogued name, a non-object value, identity for a boolean `inScope`.
- Existing tests that pinned the drop: #273's warning constant, and two `validateAIResolvedResult` tests in
  `intent-resolution-merge.test.ts` that asserted `operation` is `undefined`; they now assert the kept object with the service's
  values.
- One added phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`): the diverging operation with
  `inScope` missing. Not run here (no cluster).

## Before and after

The same probe on the fixed code (every response satisfies the output schema before and after). "Same" means readiness, token,
warnings, renegotiation reason and both `dispatchIntent` outcomes are identical to the row's "before".

| AI answer, path | Before | After |
|---|---|---|
| broken `operationClass` or `inScope` (six shapes), both resolved, different | ready, token, `createIntent`, POST sent | held, no token, `submitExistingDraft` (class `unknown` or the catalogue's scope `true`): **the honest answer's decision** (`OPERATION_DIVERGENCE`, `TARGET_DRAFT_REQUIRED`; override: `needs_renegotiation`) |
| broken `operation` (three shapes), both resolved, different | ready, token, `createIntent`, POST sent | held, no token, `unknown`, `OPERATION_DIVERGENCE`, `OPERATION_UNDETERMINED`; override: `UNKNOWN_OPERATION` |
| `operation` a string, both resolved, different | ready, token, POST sent | held, the service's `unknown` object (confidence 0); override: `OVERRIDE_NOT_ALLOWED` |
| broken `operationClass` or `inScope`, both resolved, same | ready, token | same (the deterministic object replaces the AI's, as for the honest answer) |
| broken `operation`, both resolved, same | ready, token | held, `unknown`, `OPERATION_DIVERGENCE`, `OPERATION_UNDETERMINED` (as a non-catalogued name since #271) |
| broken `operationClass` or `inScope`, only the AI / neither | held, the deterministic `createIntent`/`defined` | held, same warnings; the AI's `createIntent`/`inferred` with class `unknown` or scope `true` |
| broken `operation`, only the AI / neither | held, the deterministic `createIntent`; override dry run builds the create | held, `unknown`, `OPERATION_UNDETERMINED`; override: `UNKNOWN_OPERATION` |
| read divergence (`deleteIntent` vs `getIntent`), broken `operationClass` or `inScope` | ready `getIntent`, `AI_PATH_FAILED` | held, `deleteIntent`, `OPERATION_DIVERGENCE` (the honest answer's decision; a broken class also adds the non-gating `DETERMINISTIC_PATH_PARTIAL`, below) |
| read divergence, broken `operation` | ready `getIntent`, `AI_PATH_FAILED` | same; identical to an honest `unknown` answer (D2) |
| read agreement (`getIntent` both), broken `operationClass` or `inScope` | ready, `AI_PATH_FAILED` | ready, no `AI_PATH_FAILED` (as honest) |
| AI-only read or destructive, corroborated by the deterministic classification (hand-built, merge level; not reachable through the handler, D3), broken `inScope` | held (the AI path failed: both failed) | dispatchable, the honest answer's decision |
| the same, broken `operationClass` | held (both failed) | withheld, `OPERATION_CLASS_MISMATCH` (stricter than honest, as #271 D3 for a label outside the vocabulary) |
| confirmed-live shape, deterministic resolved | held, `DOMAIN_AMBIGUITY_DIVERGENCE`, `createIntent` | same |
| confirmed-live shape, neither resolved | held, the deterministic `createIntent`; override dry run builds the create | held, `unknown`, class `unknown`, scope `false`, the AI's confidence and reason; override `UNKNOWN_OPERATION`: identical to the honest `unknown` control |
| no `operation` value, any path (control) | the deterministic operation | same |
| honest answer, any path | - | same, the same object, no warning |

One visible difference that is not a decision: where the AI's own object is returned with the class `unknown` for a read or
destructive operation (the read divergence row), the reasoning summary, which skips read and destructive results by the class
*label* (`intent-reasoning-summary.ts:302`), is built, and adds its non-gating `DETERMINISTIC_PATH_PARTIAL`. #271 already does the
same for a class outside the vocabulary; the label read is reported as a follow-up.

## Risks / Trade-offs

- [The confirmed-live ambiguous answer, with neither path resolved, now shows `unknown` instead of the deterministic
  operation] → it is held either way; the response says the service could not tell the action, which is what the AI said; an
  honest `unknown` answer already looks like this. With the deterministic path resolved (the common case), the result is the
  deterministic side's copy and is unchanged (probe).
- [An AI answer whose operation is broken but whose operation agrees with the deterministic one is now held
  (`OPERATION_DIVERGENCE`, the M4 block's `OPERATION_UNDETERMINED`)] → the service cannot know it agreed; this is what a
  non-catalogued name already gets (#273), and the caller is asked for an explicit action. A broken `operationClass` or
  `inScope` with the same operation is unchanged (the deterministic object replaces the AI's).
- [Something outside `validateAIResolvedResult` relied on the drop] → every reader of a missing AI operation is listed in
  Context; each still runs for an answer with no `operation` value, and none can now see a broken one.
- [The warning's text changed] → its prefix, level and payload are unchanged; nothing in the repository matches the old suffix
  except #273's test, updated here.
- [`inScope` from the catalogue on an AI-only corroborated read or destructive result makes ready a result the old drop held]
  → that result is the honest answer's decision, and the old hold was an accident of the drop (D3); the row is not reachable
  through the handler today; a merge-level test pins it equal to the honest answer for each broken `inScope` shape, and a broken
  `operationClass` there stays withheld.
- [Merge conflict with #276 (`operation-dispatcher.ts`) or #278] → this change does not edit their files.
- [The integration phase cannot run here] → the unit files hold the behaviour; stated in the PR.

## Failure modes considered

- Backward compatibility: no schema change; an honest object is returned as the same object (tested), and a deterministic
  result never passes through this check.
- Hostile shape: a non-object `operation` (string, number, array, `true`), an object with a getter-free `__proto__` key, an
  `inScope` of any type: none throws (`typeof`, one `Map` lookup).
- Data drift: if the catalogue marks an operation out of scope later, a broken `inScope` follows it (`getOperationMeta`), as
  `make()` does.

## Migration / Rollback

No migration: no schema, REST path, environment variable or database change. Rollback is reverting the commit; the nine shapes
then release the divergence hold again.

## Open Questions

1. Whether the live model omits these fields today. Not determinable here; the warning's received types will show it.
