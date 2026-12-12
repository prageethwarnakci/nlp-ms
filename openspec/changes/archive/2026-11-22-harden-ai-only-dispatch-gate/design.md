## Context

See `proposal.md` — Why for the problem. Facts the approach rests on (verified
against `origin/main` @ `fac5de26`; the line numbers in this document are against
that commit and have moved in the shipped code, so look a place up by its
function name):

- **Dispatch readiness ignores confidence.** `isDispatchable`
  (`src/tools/intent-resolution.ts:3798-3803`) requires a resolved, in-scope,
  defined operation and the absence of any warning in
  `DISPATCH_GATING_WARNING_REASONS` (`:892-905`), for every operation class.
  Adding a reason to that set is enough to gate dispatch; `dispatch-intent.ts`
  is not involved.
- **The only AI-only protection is location grounding.**
  `applyLocationGroundingWarning` (`:1918-1941`) skips an unresolved result
  (`:1919`), an empty `locationId` (`:1920`), read/destructive operations
  (`:1932`) and a result whose `entityConfidence.locationStatus` is `'grounded'`
  (`:1933-1934`); otherwise it adds `LOCATION_NOT_GROUNDED`. It is called only
  from the exported `mergeAIandRegexResults` after the inner merge
  (`:1943-1956`), so no merge branch can skip it. That wrapper already receives
  a `logger` and `requestId`.
- **Two skip conditions are AI-controlled.** An empty `locationId` is treated as
  legitimate flow-through and is produced when the AI echoes a literal
  placeholder (`:519-523`). The AI's reply is parsed without any object-shape
  validation (`parseAIResponse` extracts the JSON payload from the model's text,
  then `JSON.parse`s it), and neither `sanitizeResolutionErrors` nor
  `validateAIResolvedResult` touches `entityConfidence`, so a model-supplied
  `entityConfidence.locationStatus` survives into the merged result and
  `applyLocationGroundingWarning` trusts it, although the prompts never ask for
  the field and grounding can only legitimately come from the regex alias lookup
  in `intentRegexResolution` and is copied into a merged result only by
  `reconcileLocationFromRegex` in the both-succeeded branch.
- **The operation class is also AI-influenced in the AI-only branch.** The AI
  result keeps its own `operation` object; regex's is copied in only when the AI
  omitted it (`:1733-1734`). `validateAIResolvedResult` itself accepts the AI's
  own `operationClass` of `destructive`, or `read` with a target id or
  `listIntents`, as an exemption from the required body fields (`:557-565`).
  Both `isDispatchable` (`:3786`) and the location wrapper (`:1932`) read that
  same class to decide that an operation is read/destructive.
- **A deterministic classification exists.** `classifyOperation(intent)` runs at
  the start of `intentRegexResolution` (`:3093`), from the intent text alone and
  before any entity resolution, and regex's failure results carry it (for
  example `:3299` and `:3344` return `operation`); the merge relies on the same
  independence (`:1665-1670`).
- **The AI-only branch is identifiable, but not uniquely by one predicate.**
  `aiResult.resolved && !regexResult.resolved` (`:1731`) returns the AI result
  after pushing the non-gating `DETERMINISTIC_PATH_FAILED` warning
  (`:1744-1749`; its doc comment says it does not gate, `:188-189`). A second
  return also yields a resolved result with `regexResult.resolved` false: the
  asymmetric-ambiguity return (`:1508-1589`), when the AI is the confident side
  and regex flagged ambiguity. That result is a copy of the AI result and already
  carries the gating warning `DOMAIN_AMBIGUITY_DIVERGENCE` (`:1583-1588`).
- **Observed frequency.** Neither bypass occurred in 40 AI-only runs (0 of 24
  resolved runs had an empty location, and the prompt never mentions
  `locationStatus`); the exposure was accepted, not measured as large.
- **Existing protection tests.** `tests/unit/tools/intent-resolution-merge.test.ts:904`
  pins the plain AI-only case; the tripwire file
  `tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts` pins the
  ordinary path and its header tells readers not to add tests that rely on either
  bypass. That instruction is what this change retires.

## Goals / Non-Goals

**Goals:**
- Make "a write resolved by the AI path alone is not dispatch-ready" true for
  every AI-only write, enforced by which code path produced the result and by the
  deterministic classification of the request, independent of any field in the
  AI's JSON (location, grounding status, confidences, operation class).
- Keep the ordinary AI-only result byte-identical (no new warning when it is
  already gated).
- Leave the guard in place for the planned fuzzy-location-grounding work.

**Non-Goals:**
- No change to the prompt, the output schema, REST/MCP shapes, or
  `dispatch-intent.ts`.
- No fuzzy location grounding, and no change to how both-paths-resolved results
  are gated.
- No general validation of the AI's operation object against the deterministic
  classification (see Open Questions); this change only stops the AI-claimed
  class from unlocking an exemption.
- No lenient parsing of malformed AI errors.
- Not stripping or validating the AI-supplied `locationStatus` field itself (D4).

## Decisions

### D1. Gate by merge-branch provenance and a deterministic exemption

After `applyLocationGroundingWarning`, `mergeAIandRegexResults` adds the new
warning when all hold:
1. the merged result is `resolved: true`, an AI result was supplied
   (`aiResult !== null`) and `regexResult.resolved` is false (all tested by
   truthiness, not `=== true`; see "Truthiness, not `=== true`" below);
2. the result is **not exempt**: it is exempt only when **both** the result's own
   `operation.operationClass` **and** the deterministic classification
   (`regexResult.operation?.operationClass`) are `read` or `destructive`. If the
   deterministic classification is absent, the result is not exempt (fail closed);
3. the result carries no warning in `DISPATCH_GATING_WARNING_REASONS` yet.

Why the exemption needs both: dispatch follows the result's own class, so a
result that claims `create` is a write whatever regex thinks, and a result that
claims `read`/`destructive` is only exempt when the deterministic classification
(from the intent text, not from the AI's JSON) agrees. An AI that mislabels a
create request as `read` therefore no longer escapes the backstop, and the AI
cannot unlock the exemption by itself. The existing location wrapper keeps its
own exemption unchanged; the backstop covers what it lets through.

The exemption tests each class for exactly `read` or `destructive`. Any other
value on either side, including `unknown` (what `classifyOperation` returns for an
intent that is too vague or unresolvable, `src/tools/operation-classifier.ts`), is
not exempt and keeps the result gated.

Truthiness, not `=== true`: the predicate tests `result.resolved` by truthiness,
and treats `regexResult.resolved` as falsy, because the AI's JSON is not
schema-validated (`parseAIResponse` returns whatever `JSON.parse` produced, and
`validateAIResolvedResult` checks only the operation object's field types and the
required body fields). A truthy non-boolean `resolved` (for example the string
`"true"`) therefore reaches the AI-only branch of `mergeAIandRegexResultsInner`
(`aiResult.resolved && !regexResult.resolved`) and passes the dispatch gate in
`handleResolveIntentTool` (`isDispatchable`, which tests
`(isReadOrDestructive || gatedResult.resolved)`), and
`applyLocationGroundingWarning` (`if (!result.resolved) return`) uses the same
truthiness. A predicate written as `result.resolved === true` would skip a result
that those three places all treat as resolved and dispatch-ready, which is a
bypass. A handler-level test pins this: it passes `"resolved": "true"` (with an
empty location) through the raw AI JSON and asserts that the backstop still fires
(`tests/unit/tools/intent-resolution-ai-only-dispatch-gate.test.ts`, "AI emits a
truthy non-boolean resolved"). These places are named by function because line
numbers move.

Why the predicate is sound: condition 1 holds for the AI-only branch and for the
asymmetric-ambiguity return with the AI as the confident side. The latter already
carries `DOMAIN_AMBIGUITY_DIVERGENCE`, so condition 3 leaves it untouched and no
duplicate warning appears. The other returns are `resolved: false` (both-failed,
hard-block ambiguity), have `regexResult.resolved` true (regex-only,
both-succeeded), or have no AI result. Task 1.1 enumerates every return path to
confirm this before implementation, and one test pins each.

Alternatives considered:
- **(a) Fix the location wrapper only** (ignore AI-supplied `locationStatus`, gate
  an empty location): still keyed on AI fields, so a future change reopens it.
- **(b) A warning keyed on regex `SPEC_NOT_FOUND`:** designed and dropped in
  `fix-ai-typo-confidence-gate`; covers only service-type misses.
- **(c) Make `DETERMINISTIC_PATH_FAILED` itself gating:** rejected. It is pushed
  for every AI-only result including reads and destructives, and was just renamed
  as informational (PR #152).
- **(e) A module-local `WeakSet` provenance marker set in the AI-only branch:**
  exact, but hidden state that breaks if a result is copied first; the fallback if
  task 1.1 finds a path the predicate cannot distinguish.
- **(f) Exempt on the result's own operation class only (as the location wrapper
  does):** rejected, because that class is AI-controlled.
- **(g) Never exempt read/destructive:** rejected. It would newly gate AI-only
  reads whenever regex fails, which the location wrapper deliberately avoids
  (`:1921-1929`).

### D2. A new, distinct reason, added only when nothing else already gates, and logged

New reason `AI_ONLY_UNCORROBORATED` (`VALIDATION_WARNING`, `httpStatus: 200`),
message: the write was resolved by the AI path alone, the deterministic path's
failure reason (`regexResult.errors?.[0]?.reason ?? 'unknown reason'`, as at
`:1747`), and that `override:true` is needed. It is added to
`DISPATCH_GATING_WARNING_REASONS` and to the reason list in the doc comment
(`:180-193`). Because it is added only when no gating warning is present, the
ordinary AI-only result (`DETERMINISTIC_PATH_FAILED` plus
`LOCATION_NOT_GROUNDED`) is unchanged.

The shipped message text is the reference wording (copied from
`applyAiOnlyProvenanceWarning`; `deterministicReason` is
`regexResult.errors?.[0]?.reason ?? 'unknown reason'`):

```
This write was resolved by the AI path alone; the deterministic path failed (${deterministicReason}) and nothing corroborates the result. Use override:true to dispatch anyway.
```

The specification pins only its three required elements, not the wording: it says
the write was resolved by the AI path alone; it names the deterministic path's
failure reason (or `unknown reason` when the deterministic result has no error
entry); and it states that `override:true` is needed. The text may be reworded
without a spec change as long as those three remain.

The decision branch emits one structured log line, per the repository's
convention for decision branches:
`logger.info('AI-only write gated by provenance backstop', { requestId,
deterministicReason, resultOperationClass, deterministicOperationClass })`. It
contains no user text and no secrets, and it is what lets an operator see how
often the backstop fires. `deterministicOperationClass` is the string `'absent'`
when the deterministic classification is unavailable (an explicit string is
greppable; an omitted key is not), and it is distinct from a logged class of
`unknown`, which is a real classification; neither is exempt (D1).
`resultOperationClass` is passed through as it is, so it is undefined when the
result has no operation. That is unreachable in practice: the AI-only branch
copies the deterministic operation onto the result when the AI omitted its own,
and every real deterministic result that reaches the merge carries one.

Alternative **(d)**, always adding the warning even when already gated, gives two
gating warnings on every AI-only result and changes the ordinary contract for no
safety gain. Rejected.

### D3. Specification

The requirement "A write resolved by the AI path alone with a non-empty location
stays dispatch-gated" is renamed "A write resolved by the AI path alone stays
dispatch-gated" and rewritten as the universal form; its accepted-risk exception
paragraph is removed. It defines the exemption (both the result's class and the
deterministic classification read/destructive) and adds scenarios for an AI-claimed
read/destructive class on a deterministic write, the asymmetric-ambiguity result
(exactly one gating warning), and an unavailable deterministic classification
(fail closed), alongside the empty location, AI-supplied `grounded`, override,
both-resolved, read/destructive and deterministic-only scenarios. The sibling
requirement "Existing dispatch gating for unverified locations is unchanged" is
untouched.

### D4. The AI-supplied `locationStatus` field is left alone

With D1 the field no longer affects dispatch readiness for an AI-only write, so
stripping or validating it is hygiene, not safety, and would change
`entityConfidence` output shape. Deferred (Open Questions).

### D5. Test strategy (TDD; deterministic)

The bypass inputs only arise from AI misbehaviour, so a live-AI test cannot force
them. They are covered by the existing unit harness, which stubs the AI output
(`nlpMsWith`, `aiJson`), uses a real regex failure through a mock KB, and runs
`handleResolveIntentTool` and `handleDispatchIntentTool`; the live-AI integration
test only guards that the ordinary path does not change.

Why handler-level and not a deterministic integration seam in this change: the
interface layers add no resolution or gating logic. The MCP tools call
`handleDispatchIntentTool` and `handleResolveIntentTool` directly
(`src/interfaces/mcp.ts:323`, `:350`), and the REST routes
`POST /api/v1/nlp/resolutions` and `/dispatches` (`src/interfaces/rest-api.ts:386-388`)
look up the same registered tool and call its handler (`handleToolExecution`,
`:685`, `:719`), so a REST or MCP test would add authentication, schema
validation and serialization but no coverage of the backstop. No deterministic AI
provider exists in the repository; the only seam would be a scripted
OpenAI-compatible stub served to the `custom` provider
(`src/core/providers/vercel-provider.ts:275`) in the test cluster, which is new
test infrastructure larger than this change. It is recorded as a follow-up (Open
Questions); the live typo assertion (task 2.3) covers the REST wiring of the
ordinary path.

1. **Write first, RED then GREEN**, in the existing tripwire file (its header is
   rewritten: it now protects the invariant instead of forbidding tests of the
   bypasses). Through `handleResolveIntentTool` with a real regex
   `SPEC_NOT_FOUND`, then `handleDispatchIntentTool`:
   - an AI-only write with an empty `locationId`; with an AI-supplied `grounded`
     status; and with an AI-claimed `read`/`destructive` class on a request the
     deterministic classification treats as a write: each is `dispatch.ready:
     false` with no token and carries `AI_ONLY_UNCORROBORATED`; plain dispatch is
     refused, then `override:true` is accepted (these are RED): it returns the
     confirmation path for a create, conditional or destructive result, while a
     read has no confirmation step (an override would really execute the GET), so
     the AI-claimed `read` case asserts the accepted call as a dry run with
     `override:true`, which returns the built request and executes nothing;
   - the deterministic classification absent: gated (fail closed);
   - pins that already pass: the ordinary case carries exactly
     `[DETERMINISTIC_PATH_FAILED, LOCATION_NOT_GROUNDED]`; the asymmetric-ambiguity
     result carries exactly one gating warning (`DOMAIN_AMBIGUITY_DIVERGENCE`) and
     no `AI_ONLY_UNCORROBORATED`; an AI-only read/destructive result whose
     deterministic class also says read/destructive is exempt; both-resolved,
     regex-only and AI-skipped results carry no new warning; the wrapper does not
     add the warning twice; the structured log is emitted once when the backstop
     fires and not otherwise; plus one test per return path from task 1.1.
2. **Live-AI integration guard:** extend the existing typo test in
   `intent-edge-cases-1.test.ts` to assert that `AI_ONLY_UNCORROBORATED` is absent
   from `warnings`, so the ordinary result stays as it is.
3. **Test-impact audit** of the 16 unit tests that stub `locationStatus:
   'grounded'` and of `locationId: ''` fixtures: only an AI-only result expecting
   dispatch-ready legitimately changes.
4. **Integration audit**, grepping `tests/integration` for AI-only dispatch-ready
   expectations and for reads of `result.confidence` and `errors[0].reason` (the
   lesson from PR #156). Run only the affected tests, with `--test` filters on a
   throwaway cluster; never a whole batch.

## Risks / Trade-offs

- **[Behaviour change] An AI-only write with an empty location, an AI-supplied
  `grounded` status, or an AI-claimed read/destructive class on a deterministic
  write, previously dispatch-ready, now needs `override:true`.** → Mitigation: the
  override exists and is the pattern callers already handle; these inputs are
  rare (0 of 24 resolved baseline runs had an empty location); the direction is
  the safe one; the changelog states it.
- **[Predicate inference] The condition could classify a non-AI-only path as
  AI-only, or miss one.** → Mitigation: task 1.1 enumerates every return path
  (including the asymmetric-ambiguity return found in review); one test per path;
  the `WeakSet` form (D1 (e)) is the fallback.
- **[Exemption source] Relying on regex's classification inherits its
  limitations.** → Mitigation: it comes from the intent text alone and is the same
  signal the merge already trusts (`:1665-1670`); when it is absent the backstop
  fails closed; when both classes say read/destructive the behaviour is unchanged.
- **[Test churn] Tests that stub an AI-only result as dispatch-ready change.** →
  Mitigation: the audit in D5.3 finds them first.
- **[Wider blast radius than the file edited]** Resolution logic reaches every
  AI-driven integration test. → Mitigation: D5.4 and targeted runs.
- **[Retires an accepted risk]** The archived change recorded the exposure as
  owner-accepted. → Mitigation: this change closes it; the accepted-risk memory
  entries are superseded when it ships.

## Migration Plan

Code-only change in one file plus tests; no data, schema or API-shape change.
Ship with the service; rollback is a revert of the commit. No deployment ordering
constraints: the new warning is an additional entry in `warnings[]`, which
callers already tolerate.

## Open Questions

- ~~Final spelling of the reason string (`AI_ONLY_UNCORROBORATED` is proposed).
  Deferrable: it changes no spec scenario or task.~~ Resolved: it shipped as
  `AI_ONLY_UNCORROBORATED`.
- A deterministic AI seam for integration tests (a scripted OpenAI-compatible
  stub for the `custom` provider and a test deployment that uses it), so that
  bypass inputs can be exercised end to end through REST and MCP. Deferrable: it
  is test infrastructure with its own design, to be proposed as a separate
  follow-up change; this change's backstop is covered at the handler level (D5).
- Whether to also strip or validate the AI-supplied `entityConfidence.locationStatus`
  (D4) and to validate the AI's operation object against the deterministic
  classification in `validateAIResolvedResult` as broader defense in depth.
  Deferrable: each is a separate hygiene change with its own output-shape question.
