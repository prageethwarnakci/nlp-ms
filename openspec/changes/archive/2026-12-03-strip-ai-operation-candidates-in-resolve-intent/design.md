## Context

See `proposal.md` for the motivation. Line numbers are at `HEAD 6a49a58c` (`origin/main` after #248 and #250) and
were re-checked for this change; the issue's numbers for channel 6 are stale (it says the service sets the field
at `:4121`; it is `:4329` now).

**Who writes `operationCandidates`.** One assignment in all of `src/`:
`gatedResult.operationCandidates = gatedResult.operation.candidates.map(...)` (`intent-resolution.ts:4329`), inside
the M4 block (`:4324-4337`), guarded by `!gatedResult.refinementNeeded && gatedResult.operation?.candidates?.length`.
The field is typed on the result (`:157`) and declared in the output schema as
`z.array(z.object({ operation: z.string(), reason: z.string().optional(), confidence: z.number() })).optional()`
(`:289-293`; `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` starts at `:255`). It appears nowhere in `src/db`, so no audit row
stores it. The prompt never asks the AI for it: `prompts/intent-resolution.md:106-108` and `:147` describe
`candidates` inside the `operation` object, and the top-level name occurs in no prompt.

**How an AI-written value could reach the response.** The AI's JSON is parsed with no shape validation
(`parseAIResponse`) and then is, or is copied into, the result:
- `validateAIResolvedResult` (`:623`) runs `stripAiServiceFields` on it first; the function deletes four keys and the
  service-owned warnings (`intent-reasoning-summary.ts:199-207`) and not `operationCandidates`.
- The merge returns the AI's object (`return aiResult`, `:2120`, `:2145`, `:2224`, `:2270`, `:2296`) or spreads it
  (`const chosen = { ...confidentResult }` for the divergence branch, `:1917`; `{ ...(aiAmbiguous ? aiResult : regexResult) }`
  for the hard block, `:1990`).
- `applyReasoningFields` calls the same strip on the final result with the narrow post-merge reason set
  (`intent-reasoning-summary.ts:463`, and in its catch `:502`); the handler calls it once, at `intent-resolution.ts:4289`,
  before the M4 block.
- `wrapMcpResponse` serialises the result and omits JSON `null` (`:1749-1757`), so a `null` never reaches the response.

Nothing else reads or removes the key. After the M4 block, the handler never writes `refinementNeeded`
(`intent-resolution.ts:4324-4485`: every occurrence is a read).

## Goals / Non-Goals

**Goals**
- A response never carries a top-level `operationCandidates` the AI wrote, on any merge path.
- The service's own value, built from `operation.candidates`, is unchanged.
- Record what was determined about the AI value and what it does and does not say about `intent-resolution-6`.

**Non-Goals**
- Channel 2 of #239: whether AI-written top-level `guidance` should be kept. An owner decision; this change does
  not touch `guidance`.
- Bounding or validating anything the service builds from AI values (D4).
- Any change to the M4 block, the merge, the dispatch gates, the schemas, or `src/tools/intent-resolution.ts` at all
  (issue #240 edits that file in parallel; this change keeps its edit surface to one other file).

## Finding: the AI's value survives the merge

The handler-level test `tests/unit/tools/intent-resolution-operation-candidates-strip.test.ts` runs the real
`handleResolveIntentTool` with the real custom AI provider and the real AI SDK against the PR #248 stub
(`tests/integration/infrastructure/stub-ai-provider-server.js`), started in the test process on a loopback port.
The stub answers a scripted JSON that writes its own `operationCandidates` (with a canary string in `reason`);
only `searchKnowledgeBase` and the audit write are mocked. Each case also proves the AI answer was the one used (the
stub recorded a call for the script and the response has no `AI_PATH_FAILED` warning), so "the key is absent"
cannot be a result of a failed AI path. Observed on the unmodified code, before any fix:

| Case (merge path) | Response before the fix |
|---|---|
| AI and deterministic path agree, AI JSON returned as the result | the AI's list, canary included |
| Both paths ambiguous, hard block (`chosen = { ...aiResult }`, `:1990`), `refinementNeeded: true`, `resolved: false` | the AI's list, canary included |
| Deterministic path ambiguous, AI the confident side (`chosen = { ...confidentResult }`, `:1917`), `DOMAIN_AMBIGUITY_DIVERGENCE` | the AI's list, canary included |
| AI writes a string, an object, entries without `confidence`, entries with wrong types | that value, and the response fails `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` at the `operationCandidates` path only (the rest validates) |
| AI writes `null` | absent (`wrapMcpResponse` omits nulls); green before and after, kept as a control |
| Operation ambiguous, the AI also writes a list (service M4 applies) | the service's list, exactly (M4 assigns over the AI's); green before and after, kept as a pin (D3) |

Not exercised individually: the `return aiResult` exits at `:2120`, `:2145`, `:2224`, `:2270`, `:2296`. They return the
same object the three cases above start from, and the strip runs on that object before any of them
(`validateAIResolvedResult`), so the one-line fix covers them; none has its own case.

### What this does and does not say about `intent-resolution-6`

The archived note (`2026-11-24-state-dispatch-withheld-in-gating-warnings/tasks.md:100`) records one CI failure in
"AMBIGUOUS: domain-ambiguity-first + operation-ambiguity co-occur": `operationCandidates` defined where the test
expects it undefined. That is the `refinementNeeded: true` branch (`intent-resolution-6.test.ts:234-240`), and the
note suggests checking whether the AI result carries a top-level `operationCandidates` that the `{...aiResult}` spread
in the both-paths-ambiguous branch passes through.

- Shown: that branch does pass an AI-written value through (second row above).
- Shown by reading, not by a run: the service's own M4 cannot produce the symptom. It assigns only when
  `refinementNeeded` is falsy (`:4324`), and the handler writes `refinementNeeded` nowhere after it. So in this tree an
  `operationCandidates` that is defined next to `refinementNeeded: true` can come from the AI's value, and from no
  other writer I found.
- Not shown: that the live model wrote the field in that CI run. The prompt does not ask for it, and the failed run's
  response and server log were not kept (the archived note says so). The model's output in that run is unknown.

So this is **a mechanism that fits the symptom, not an explanation of it**. It is consistent with the failure; it is
not established as its cause, and this change does not claim the flake is fixed. It does give the theory a test: with
this change merged, the AI's value can no longer reach a response, so a recurrence of `operationCandidates` defined
beside `refinementNeeded: true` would contradict the theory and point at a mechanism not found here. If that happens,
capture the failing request's response and the server log first (the archived note's own instruction).

## Decisions

**D1. Drop the AI's top-level `operationCandidates`; do not bound it or validate its shape.**
Why: the service is the field's only legitimate writer, and the M4 block can always rebuild the list from
`operation.candidates`. The AI is not asked for it, so no AI value has to stay. A shape check would not fix the
actual problem: a well-formed AI list is still operation names and reasons the AI chose, shown beside `ambiguous` and
`dispatch` as the service's own finding, and it can appear where the service found no operation ambiguity (first row of
the table) or where the contract says none is attached (the hard block, `openspec/specs/operation-ambiguity-candidates/spec.md`).
Alternatives considered: (a) validate the shape and keep a well-formed list, rejected for that reason; (b) bound the
`reason` text as channel 1 does, rejected for the same reason (it would leave the presence problem); (c) leave it and
document it, rejected because a malformed value breaks the output schema, which is a hard MCP error rather than a graceful
result (the same hazard `validateAIResolvedResult` already handles for an incomplete `operation`, `:629-645`).

**D2. Put the delete in `stripAiServiceFields`, one line.**
Why: it is the function that already owns "keys the AI must not write", it runs on the AI's JSON before every merge
branch (`:623`), and it runs again on the final result (`intent-reasoning-summary.ts:463`), which also covers any path
where an AI object reached the result without going through `validateAIResolvedResult`. The issue names this function.
Alternatives: (a) a delete inside `validateAIResolvedResult`, rejected: the same effect on the AI JSON, but an edit to
`intent-resolution.ts` while #240 edits that file, and no second line of defence; (b) clear the field unconditionally
in the M4 block when M4 does not apply, rejected for the same conflict reason (it is a sound belt-and-braces option if
a later change is already editing that block).

**D3. The service's value is written after every strip; pin that, do not restructure.**
`stripAiServiceFields` is also the post-merge strip, so a call to it after the M4 block would delete the service's own
`operationCandidates`. Today it cannot happen: `applyReasoningFields` (both strip calls) runs at `:4289`, the M4
assignment at `:4329`, and the function is called once per request. The JSDoc now says the field must be written after
`applyReasoningFields`. The pin is the handler-level test "an ambiguous operation yields exactly the service-built list,
with the AI-written top-level value gone" plus its control: if a strip ever runs after M4, both fail. Alternative: split
the function into a pre-merge-only strip that owns this key, so the post-merge call cannot reach it. Rejected for now: it
adds a second entry point for a hazard a test already pins, and it would reshape code `design.md` of earlier changes
describes as one function. Revisit if a second post-M4 strip is ever added.

**D4. The `reason` text inside the service-built list is not changed.**
The M4 block copies `operation`, `reason` and `confidence` from `operation.candidates` (`:4329-4333`), and
`operation.candidates` is itself AI-written when the AI is the operation source (the prompt asks the AI to list competing
operations there, `:106-108`, `:147`). So the service-owned list can carry AI-written `reason` text of any length. That is
the structured-AI-value class (`candidates[]`, `operation.*`) that `bound-ai-text-in-resolve-intent` recorded as open
(its design, Open Questions 3). It is a different channel from #239 channel 6, which is about the AI's own top-level
key; bounding it would edit the M4 block in `intent-resolution.ts`. Not done here; listed under Open Questions.

**D5. No log line for the drop.**
The four keys the strip already deletes are dropped silently, and the log for dropped warnings carries a reason name
and a count because those are set members. There is nothing to log here that is not the AI's text or the fact that the
model wrote an unrequested key, which is not an operator signal and would add a line to the hot path of every resolution
that carries one. No logger parameter is added to `stripAiServiceFields`.

**D6. Test strategy.**
The primary test is handler-level and in-process (above), because this environment has no `kind`, `kubectl` or
`OPENAI_API_KEY`, and the knowledge-base submodule is absent, so the cluster-based `ai-stub` batch cannot run here. It
runs the same code the batch does (real handler, real provider, real SDK, real stub) and it runs in the unit job. One
phase is also added to the existing positive case of `tests/integration/tools/ai-stub-resolve-intent.test.ts` (the same
intent, after its first phase has finished and its script is cleared, so no two scripts share a `match` under
`describe.concurrent`): the scripted agreeing answer plus an AI-written `operationCandidates`, asserting the response has
none and that the canary appears nowhere. It asserts a key and a canary, never AI-written message text. The batch wiring is
untouched: `ai-stub-runner-wiring.test.ts:72` pins `BATCH_AI_STUB` to that one file.

## Risks / Trade-offs

- [A strip placed after the M4 block deletes the service's own list] -> D3: JSDoc, and two handler-level tests that fail.
- [A future writer sets the field before `applyReasoningFields` and is deleted by the layer-two strip] -> the JSDoc
  says the field is written after it; the positive test covers the M4 writer only, which is the only writer today.
- [A client relied on an AI-written list on a response where the service attached none] -> none in this repository
  (`intent-resolution-6.test.ts` reads the field only in the two branches this change keeps correct); on the hard-block
  branch the contract already said none is attached.
- [The integration phase cannot run here, so its first real run is CI job `integration-test (ai-stub)`] -> it is the
  existing positive case's calibration plus one assertion; if it fails in CI the unit file still holds the behaviour.
  Stated in the PR body, not hidden.
- [Silent drop hides that the model writes the field] -> accepted (D5); the unit tests, not a log, are the signal.

## Failure modes considered

- Data drift: none; no stored data holds the field.
- Race: none; the strip edits a per-request object in place.
- Backward compatibility: see the client risk above; no schema change.
- Hostile shape: a string, an object or a wrong-typed entry list is deleted by key, never read, so no value or length
  matters.

## Migration / Rollback

No migration. Rollback is reverting the one-line delete and its JSDoc; there is no data change to undo. After a rollback
the AI's top-level value reaches the response again exactly as in the table above.

## Open Questions

1. **Channel 2 of #239 is still open and is not changed here:** whether AI-written top-level `guidance` should be kept at
   all (carried through at the divergence and hard-block branches, and written for the AI by `prompts/intent-resolution.md:44`).
   An owner decision.
2. The service-built `operationCandidates` carries AI-written `reason` text through `operation.candidates` unbounded (D4);
   same class as the open item of `bound-ai-text-in-resolve-intent`. A follow-up issue is recommended; none was opened.
3. The `intent-resolution-6` failure remains unexplained (see the finding above): a mechanism fits, no cause is shown.
4. Whether `stripAiServiceFields` should be split so the post-merge call cannot reach a key the service writes later (D3).
