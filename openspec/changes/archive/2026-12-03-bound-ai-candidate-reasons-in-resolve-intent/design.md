## Context

See `proposal.md` for the motivation. Line numbers are at `HEAD 84dcbde7` (`main` after #255) and were re-read for this
change; the issue's numbers still hold for the M4 block.

**Who writes a candidate `reason`.** Two writers put text in `operation.candidates[].reason`:

- The deterministic classifier, with fixed strings: `operation-classifier.ts:265-268` ("create verb detected", "delete verb
  also detected", for an intent with both a create verb and a delete verb) and `:326-329` ("definite reference to a service,
  no explicit draft", "could be create-then-acknowledge", for "submit the surgical slice"). The longest is 50 characters.
  `reconcileOperation` (`:454-457`) writes two more ("AI classification", "deterministic classification"), but nothing in
  `src/` calls it (only `src/evaluation/run-operation-classification.ts` and unit tests), so it is not on the
  `resolveIntent` path.
- The AI model, in its answer's `operation` object. `resolveIntent` takes that object as the result's `operation`, with
  no shape check beyond "is `operation` a string, is `operationClass` a string, is `inScope` a boolean"
  (`validateAIResolvedResult`, `intent-resolution.ts:638-646`). `normalizeAIOperation` (`operation-classifier.ts:387-399`,
  the code the issue points at) does validate each candidate's `operation` against the catalogue, but it is only used by
  `classifyOperationAI`, which `resolveIntent` does not call, and by the evaluation harness. So the issue's pointer
  at `:387-399` is the right code for the wrong path: the production path never goes through it.

**Which `operation` the response carries.** `mergeAIandRegexResultsInner` keeps the AI's `operation` when the AI is the only
path that resolved, or neither did and the AI's failure is returned (`:2071-2147`), and when both resolved and the two name
different operations (`:2290`, with an `OPERATION_DIVERGENCE` warning at `:2300`). When both name the same operation it
replaces the AI's with the deterministic one (`:2267-2272`), and the AI's candidates are gone. So an AI-written candidate list is returned exactly when the AI's operation
is the one kept.

**Every reader of `operation.candidates`.** The M4 block (`:4341-4354`) copies `operation`, `reason` and `confidence` into
`operationCandidates` (`:4346-4350`), joins `reason ?? operation` into `guidance` when it is unset (`:4352`), and logs the
whole array (`:4354`). Everything else reads the count only: `dispatch-intent.ts:344` and `:364`,
`intent-reasoning-summary.ts:438`. The response also carries `operation.candidates` itself, because `operation` is a
result field (`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, `:277-281`). The audit row stores the operation's service, name and
class and nothing of the candidates (`buildResolutionAuditData`, `:4168-4170`).

## Goals / Non-Goals

**Goals**
- A candidate `reason` the AI wrote is bounded in length, one line and best-effort masked in every place a caller or a log
  sees it: `operation.candidates[].reason`, `operationCandidates[].reason`, `guidance`, and the `Dispatch blocked: ambiguous
  operation` log.
- The number of candidates cannot multiply that text without limit.
- A reason the service wrote is returned byte for byte unchanged, and an honest short AI reason with it.

**Non-Goals**
- The other structured AI fields from the #250 design (`candidates[].serviceType`, `matchedAlias`, `domainKey`,
  `operation.reason`, `operation.confidenceReason`, `operation.target.*`, `constraints.*`, `renegotiationReason`) and
  channel 2 of #239 (the AI's top-level `guidance`). Still open.
- Verifying that a reason is true. A short hostile sentence is still text the AI wrote, bounded but not checked (D1).
- Any change to the output schemas, the REST shapes, the M4 block, the merge or a dispatch decision.

## Finding: where the text reaches, on the unmodified code

The probe is a handler-level test through the real `handleResolveIntentTool`, with the scripted AI of
`tests/unit/tools/helpers/reasoning-summary-harness.ts` and the harness's canned knowledge base. The AI answer carries two
candidates: `createIntent` with a reason of 5,000 characters (`LONGCANARY-` and a run of `x`), and `submitExistingDraft` with
`Authorization: Bearer sk-live-CREDCANARY123 password=hunter2CREDCANARY`. Each sink is the JSON text of the response field, or
of every call to the logger (all five levels), or of every call to the mocked audit write.

| Case (how the AI's `operation` is, or is not, kept) | `operation.candidates` | `operationCandidates` | `guidance` | log `Dispatch blocked: ambiguous operation` | audit |
|---|---|---|---|---|---|
| Both resolved, the paths name different operations | long and credential text | long and credential text | long and credential text (5,121 characters) | long and credential text | none |
| Only the AI resolved (the deterministic path finds nothing) | same | same | same | same | none |
| Neither resolved, the AI's operation kept, no `refinementNeeded` | same | same | same | same | none |
| AI unresolved with `refinementNeeded: true` (M4 does not run) | **long and credential text** | absent | the AI's own text, not the candidates | no line | none |
| Both resolved and name the same operation (control) | the deterministic operation's, no AI text | none | none | none | none |
| No AI at all, intent "create and delete the surgical slice in Sydney" | `create verb detected`, `delete verb also detected` | same two | `Ambiguous operation — please clarify: create verb detected; delete verb also detected` | (service text) | none |

Three things in it decide the design:

1. **The text reaches the caller without the M4 block.** The fourth row has no `operationCandidates`, no candidate guidance and
   no log line, and still returns the text in `operation.candidates[].reason`. A bound at the M4 block alone would fix
   three of the five places and leave the response's own `operation` carrying what the AI wrote.
2. **The service writes its own reasons into the same field** (last row). That answers the issue's "not determined": a bound
   that rewrites short, one-line text would change what the service says.
3. **The audit write is not a sink**, so nothing stored carries the text.

Not determined, and not determinable here: whether the live model ever writes a candidate `reason`. The prompt does not ask for
one, no live provider is reachable from this environment, and the AI's answers in CI are not kept. The fix does not depend
on it.

## Decisions

**D1. Bound the text with `boundAiText`; do not drop it and do not replace it.**

| Option | Honest short AI reason | Service reason | Needs provenance | If the classifier gains a reason later | Residual |
|---|---|---|---|---|---|
| (a) Bound: `boundAiText(reason, MAX_AI_TEXT_LENGTH)` | kept | unchanged (it is short, one line, not credential-shaped; a test pins it) | no | kept, as long as it is under 500 characters and has no credential shape | a hostile sentence of at most 500 characters, one line, still presented as the service's |
| (b) Drop an AI-written reason, keep service text | lost | kept | **yes** | dropped unless someone also updates the list | none from the reason text |
| (c) Replace with a sentence generated from the operation names | lost | lost, or kept only with provenance | **yes** | lost | none from the reason text |

The deciding fact is provenance. A candidate is `{ operation, confidence, reason? }` and the reason is a bare string for both
writers. After the merge nothing says which wrote it: the merge returns the AI's `operation` or the deterministic one whole,
and `reconcileOperation`'s mixed lists are unreachable. (b) and (c) therefore need either a new field on
`OperationCandidate` (a type change on a shape that has a published output schema, which must not change, so it would have to
be stripped again before the response) or a closed list of the service's strings kept in step with the classifier. The closed
list fails the wrong way: a reason added to the classifier and not to the list is silently dropped or replaced, and the
service's own explanation disappears from the response. (a) fails the other way: text that is too long or credential-shaped is
cut or masked, and a service reason of that kind does not exist.

(a) is also the decision #250 made for the same class of text (`bound-ai-text-in-resolve-intent`: a message is bounded and
kept, "bounding keeps the signal where dropping it would lose it"), so a caller reading a warning's message and a candidate's
reason sees the same rule. It is a rule the code already has, with its 1 MiB pre-cut, so it cannot throw on a huge value.

What (a) does not give, stated plainly: it limits length, lines and credential shapes. It does not stop a short sentence that
says something misleading. The #250 design accepted the same residual for warnings. If an owner wants candidate reasons to be
service text only, (b) with a closed list is a small follow-up on top of the ingress point of D2; the bound can stay as the
second line.

The bound is `MAX_AI_TEXT_LENGTH` (500), not the 64-character identifier cap. A reason is read by a person, and it is not
matched by equality anywhere (the readers are listed in Context), so the identifier rule's reason for not rewriting
(forgeable service reasons) does not apply here; masking and one-line do.

**D2. Bound at the point the AI's JSON is cleaned, not at the M4 block.**
`validateAIResolvedResult` is the one place the AI's parsed JSON becomes a result (called once, `intent-resolution.ts:2660`),
and it already bounds warning and error text for the same reason (`:659-665`). Bounding the candidates there means the
response's `operation`, the service-built list, the guidance join and the log all read the same bounded value, so there is
nothing to keep in step. Alternatives: (a) bound in the M4 block, rejected by the finding above (the response's own
`operation.candidates` and the `refinementNeeded` case stay unbounded) and because it is the region the neighbouring work
reads; (b) both, rejected: the second copy would be dead code today, and the handler-level tests that read every sink are
the guard that a future path does not bypass the first. The deterministic path's operation never goes through this function
and does not need to (D1).

The edit is one block of about ten lines after the incomplete-operation check (`:646`), which keeps it away from the two
regions the #256 work edits (`:3660` and `:4280-4291`) and from the M4 block. It runs before the `if (!aiResult.resolved)`
return, so an unresolved AI answer is bounded too. The helper itself lives in `operation-classifier.ts`, the file that owns
`OperationCandidate` and the parse of an AI answer's candidates, so `intent-resolution.ts` gets a call and not logic.

**D3. At most `MAX_OPERATION_CANDIDATES` (8) entries, kept from the front.**
A per-reason bound alone leaves the total unbounded: the guidance joins every entry, the response and the log carry every
entry, and a list of 10,000 entries of 500 characters is 5 MB. Eight is one more than the seven operations the prompt names as
the model's choices (`prompts/intent-resolution.md:140`), so an honest list does not reach it; the deterministic classifier
writes two. Alternatives: no cap (guidance stays unbounded, which the issue is about), a cap only in the guidance join (the
list and the log would still carry everything, and the guidance would name fewer operations than the list holds), dedupe by
operation (rewrites what the list means, and still leaves a list of eight-hundred distinct strings, since this path does not
validate the operation, D8). It does not change a dispatch decision: ambiguity is `candidates.length > 0` everywhere it is
read, and a non-empty list stays non-empty.

**D4. What the helper does to one entry.**
- A string `reason`: `boundAiText(reason, MAX_AI_TEXT_LENGTH)`. The entry is returned as the same object if that equals the
  input, so an honest answer is not copied.
- A `reason` that is not a string (a number, an object, `null`): removed. The output schema types it as an optional string,
  so a non-string already made the response invalid, and in the guidance it printed `[object Object]`.
- A `reason` that is empty after the bound: removed, so the guidance names the operation instead of a blank slot (`reason ??
  operation` only falls back for `undefined`).
- `operation` and `confidence` are not touched (D8).
- An entry that is not an object is left as it is, and a `candidates` value that is not an array is not touched: the helper
  never throws on what the AI wrote (a malformed list is the existing hazard of D8).

**D5. Logging.** The M4 log call is unchanged: it logs `operation.candidates`, which is now bounded in both text and count.
The helper's counts feed one new info line at the bound (`AI operation candidates bounded`: `requestId`, `entriesDropped`,
`reasonsChanged`), written only when something changed, never carrying the text (the convention of #250: counts and shapes,
no values). Level `info`, not `warn`: a long reason is not an operator-actionable fault.

**D6. `normalizeAIOperation` uses the same helper.** It is the classifier's own parse of an AI answer into a "trusted
`OperationClassification`", and a reason it keeps is `typeof c.reason === 'string' ? { reason: c.reason } : {}`
(`:387-392`). It has no `resolveIntent` caller today (D1, Context), so this is not needed for the fix; it is one call, and
it means the day `classifyOperationAI` is wired into the pipeline, the bound is already there.

**D7. Tests.**
- Handler-level, `tests/unit/tools/intent-resolution-candidate-reason-bound.test.ts`: the real handler with the shared harness
  (`nlpMsAnswering`, `installKb`, `resolve`, `silentLogger`), not the HTTP stub of #248. The change is on the parsed JSON, so
  the provider and SDK path the stub exercises is not under test; the harness is shared, so there is no new fixture to
  duplicate. Each case reads every sink (the three response fields, the logger at all five levels, the audit write) and proves
  the AI answer was used (`toolLoop` was called, no `AI_PATH_FAILED` warning, and the AI's candidates are in the response).
- Helper-level, `tests/unit/tools/operation-candidate-reason-bound.test.ts`: identity for a short reason (the same object),
  the exact 500 and 501 boundary, masking, one line, idempotence, non-string and empty reasons, the entry cap, hostile
  shapes, `normalizeAIOperation`, and the pin for the issue's question: every `reason: '...'` literal in
  `operation-classifier.ts` passes through the bound unchanged, and `classifyOperation` on the intents that reach both
  ambiguity branches yields candidates the helper returns unchanged.
- One phase added to `tests/integration/tools/ai-stub-resolve-intent.test.ts` (CI job `ai-stub`). It cannot run in this
  environment (no cluster, no `OPENAI_API_KEY`, no knowledge-base submodule), so its first real run is CI.

**D8. Left alone, found while reading.** `operation.candidates[].operation` and `.confidence` are not validated on the
`resolveIntent` path (only `normalizeAIOperation` checks the operation against the catalogue). So `guidance` can still carry
an AI-written string through the fallback `reason ?? operation`, when the AI gives a very long `operation` name and no
reason. That is the same family as the other open fields of #250's list and not a candidate *reason*; it is stated here
and in the PR as open, not fixed. A `candidates` value that is not an array, or an `operation` that is not a string, is read
by the M4 block without a shape check (`:4341`, `.map`); reading only, not run. Same status.

## Risks / Trade-offs

- [A caller relied on a reason longer than 500 characters, on two lines, or on more than 8 candidates] -> none in this
  repository (Context); an honest AI is not prompted for a reason and lists two.
- [The 500-character cut or the masking changes a service reason that is added later] -> a test scans the `reason` literals of
  `operation-classifier.ts` and fails if one is changed by the bound.
- [A short hostile sentence still reaches the caller as service text] -> accepted, as #250 accepted it for warnings; D1 says
  what the follow-up is.
- [The credential masking is best-effort] -> same as #250: a cookie, a bare token or a PEM key passes through; the length
  bound limits the exposure.
- [A future path puts an AI `operation` into a result without `validateAIResolvedResult`] -> the handler-level tests read
  every sink, so a bypass shows as a failure; the call site is next to the other AI-text bounds.
- [The integration phase cannot run here] -> the unit files hold the behaviour; stated in the PR.

## Failure modes considered

- Data drift: none; nothing stored holds the candidates (the audit row stores name, service and class).
- Race: none; the helper builds a value from one request's object and the function runs once per request.
- Backward compatibility: see the first risk; no schema change, and a response the service itself produced is unchanged.
- Hostile shape: a non-array `candidates` or a non-object entry is not touched and not thrown on (D4); a string whose
  `toString` throws cannot occur, because only a real `string` is passed to `boundAiText`.

## Migration / Rollback

No migration: no schema, REST path, environment variable or database change. Rollback is reverting the call and the helper;
text the AI wrote is then returned unbounded again, exactly as in the table above.

## Open Questions

1. Whether candidate reasons should be service text only (D1 (b)). An owner decision; this change is the ingress point it would
   build on.
2. `operation.candidates[].operation` and `.confidence`, and a non-array `candidates`, are unvalidated on the `resolveIntent`
   path (D8). A follow-up issue is recommended; none was opened here.
3. The other structured fields of #250's list, and channel 2 of #239. Unchanged.
4. Whether the live model writes a candidate `reason` at all. Not determinable here.
