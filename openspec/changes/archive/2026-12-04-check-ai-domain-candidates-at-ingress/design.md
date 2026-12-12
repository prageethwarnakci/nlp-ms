## Context

See `proposal.md` for the symptom. Line numbers are at `HEAD f79cf061`, re-read for this change, before its own edit. The checks
this change sits beside are #265/#269 (`sanitizeAiOperationCandidates`, `src/tools/operation-classifier.ts:487`, called at
`src/tools/intent-resolution.ts:679-688`), #259 (`boundOperationCandidates`, `operation-classifier.ts:420`) and #250
(`boundAiText`, `src/core/safe-error-text.ts:169`). The two ambiguity merges' candidate rule is #294's
(`keep-ambiguity-candidates-and-explanation`, Engram `architecture/ambiguity-keeps-candidates-and-explanation`); it is not
re-opened here.

### Where the AI's top-level `candidates` goes today

`doIntentResolution` runs both paths together (`:2735-2738`), parses the AI's answer with `JSON.parse` (`parseAIResponse`,
`:448-470`), checks it once (`validateAIResolvedResult`, `:2798`, its only caller), then merges (`:2816`).
`validateAIResolvedResult` (`:613-796`) checks the service-owned keys, the `operation` object (`:647-669`),
`operation.candidates` (`:679-688`), `warnings`/`errors` (`:701-705`) and `guidance` (`:712-727`), all before the `resolved`
return (`:729`). It does not read the top-level `candidates`.

| Merge branch (`mergeAIandRegexResultsInner`) | What happens to the AI's `candidates` |
|---|---|
| Divergence (PRD #68), `:2099-2150` | `domainCandidatesForAmbiguity` (`:2109-2111`): patch, then complete entries only (#294) |
| Hard block, `:2152-2201` | the same helper (`:2165-2167`) |
| Both failed, `:2210-2272` | returned on `aiResult` as written (`:2271`); the infrastructure-only case returns the deterministic result (`:2235`) |
| Only the AI resolved, `:2275-2297` | returned as written (`:2296`) |
| Only the deterministic path resolved, `:2299-2310` | not returned (the deterministic result is) |
| Both resolved, `:2312-2451` | returned as written (`:2375`, `:2425`, `:2451`) |

#294's helpers: `isCompleteDomainCandidate` (`:1981-1988`: three non-empty strings and `typeof confidence === 'number'`),
`completeDomainCandidates` (`:1999-2011`: non-objects out, the deterministic-confidence patch `:2002-2009`, then the predicate),
`domainCandidatesForAmbiguity` (`:2023-2044`, its `Domain candidates incomplete` log `:2034-2042`) and `setDomainCandidates`
(`:2047-2050`). The patch gives the candidate for the service type the deterministic path resolved that path's number
(`regexResult.entityConfidence.serviceType`), whatever the AI wrote, and runs before the predicate, so it can complete a
candidate whose only gap is its confidence (#294 D3, pinned by
`tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts` "the deterministic number still completes a
candidate ...").

No dispatch decision reads the top-level `candidates`: the gates read `ambiguous`, `refinementNeeded` and
`operation.candidates` (`dispatch-intent.ts:355`, `intent-resolution.ts:4521`, `intent-reasoning-summary.ts:453`); the only
other reader is the divergence warning's text (`formatContestedServices`, `:1970-1978`, which bounds each name).

The response is written by `wrapMcpResponse` (`:1865-1874`): `null` values are omitted, and JSON writes a non-finite number as
`null`. The MCP tool validates that against `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (`:268`; registered at
`src/interfaces/mcp.ts:216-230`), whose candidate needs all four fields and a `z.number()` confidence (`:272-277`). The REST
route (`src/interfaces/rest-api.ts:387`) does not validate the output.

### Observed (handler-level probe on `f79cf061`)

Shared scripted-AI harness (`tests/unit/tools/helpers/reasoning-summary-harness.ts`), the AI's answer given as raw text so
that `1e999` reaches `JSON.parse`. "Complete" is `{ load-balancer, load-balancing, "load balancing", 0.85 }`. The values:
an incomplete entry (`[complete, { no matchedAlias }]`), a string, `[complete, null]`, and one complete entry whose confidence
is `1e999`, `-0.2` or `1.5`. "Schema ✗" means the response fails `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`.

| Path (intent, knowledge base, AI answer) | `dispatch.ready` | incomplete entry | string | `null` entry | `1e999` | `-0.2`, `1.5` |
|---|---|---|---|---|---|---|
| F1 both agree (one service, AI resolved) | `true` | **schema ✗** | **schema ✗** | **schema ✗** | **schema ✗** | **returned** |
| F2 only the AI resolved (empty KB) | `false` | **schema ✗** | **schema ✗** | **schema ✗** | **schema ✗** | **returned** |
| F3 both failed (empty KB, AI unresolved) | `false` | **schema ✗** | **schema ✗** | **schema ✗** | **schema ✗** | **returned** |
| A1 hard block (two services, AI ambiguous) | `false` | complete entry kept | deterministic list | complete entry kept | **schema ✗** | **returned** |
| A2 divergence (two services, AI resolved) | `false` | complete entry kept | deterministic list | complete entry kept | **schema ✗** | **returned** |
| A3 divergence (one service, AI ambiguous) | `false` | complete entry kept | none | complete entry kept | **schema ✗** | **returned** |

No case throws or returns `UNEXPECTED_ERROR`, and the AI's list changes no `dispatch` state. A `NaN` in the answer is not JSON:
`parseAIResponse` returns `PARSE_FAILURE` and the AI path counts as failed (on F1 the result is the deterministic one,
schema-valid), so `NaN` cannot reach the check through the handler; the unit tests feed it to `validateAIResolvedResult`
directly.

## Goals / Non-Goals

**Goals**
- Every path sees the AI's top-level `candidates` checked: complete entries with a finite confidence in [0, 1], bounded text,
  the four keys only, or no key at all.
- One definition of a complete candidate, shared by the ingress check and the merges.
- A candidate whose only gap is its confidence, for the service type the deterministic path resolved, is still completed with
  the deterministic number on the ambiguity merges.
- Every honest result unchanged (same list, same objects, no log line), and no dispatch decision, schema or REST change.

**Non-Goals**
- Checking the AI's `domainKey` / `serviceType` against the knowledge base's domains. The list is informational (no gate reads
  it); verifying it needs the knowledge base's domain list at ingress. Not proposed.
- A cap on the number of entries (#259 caps `operation.candidates` at 8). The issue does not ask for one; an honest list has at
  most one entry per knowledge-base domain. Reported as a follow-up.
- The deterministic path's candidates (built by `selectDomainContext`, `:3483-3589`, always complete), and the merges' rule
  for which list an ambiguous result keeps (#294).
- `operation.candidates`, `operationCandidates`, and the other AI fields: unchanged.

## Decisions

**D1. The check runs in `validateAIResolvedResult`, before the `resolved` return.** It is the one place every AI answer passes
(`:2798`, its only caller), every other AI-field check lives there, and it runs before any merge branch reads or copies the
object. Before the `resolved` return (`:729`) because the ambiguous and failed answers (A1, F3) carry the list too. One helper,
`checkAiDomainCandidates`, sits beside #294's helpers and returns the list to keep (or none) and counts. Alternatives: check in
each of the three non-ambiguity branches (rejected: three copies, and a fourth path added later would miss it, which is how
this issue arose); check at the output (`wrapMcpResponse`; rejected: the merges and the divergence text would still read the
raw list, and an output-side check hides the defect instead of refusing the input).

**D2. One predicate, tightened to a confidence in [0, 1].** `isCompleteDomainCandidate` stays the single definition and now
requires `0 <= confidence <= 1` (`isCandidateConfidence`), which also excludes `NaN` and both infinities. The ingress check and `completeDomainCandidates`
(the merges) both use it. The range is the one the type (`:131`, "0-1 match confidence") and the prompt
(`prompts/intent-resolution.md:56`) give, and the deterministic path only writes 1.0, 0.7 or numbers between
(`scoreAliasMatch`, `:3352`), so no deterministic candidate changes. An entry outside the range is dropped, not clamped: a clamped 1.5
would be a number the AI did not write and the service did not compute. The schema is not changed (the issue's scope).

**D3. The deterministic-confidence repair also runs at ingress, before the predicate; the merges keep their patch.** The
ingress check receives the deterministic result as an optional fourth parameter (its one caller has it: both paths settle before
it runs, `:2735-2744`). For an entry whose confidence is not a finite number in [0, 1], and whose `serviceType` is the one the
deterministic path resolved, it takes the deterministic number, exactly the match rule of #294's patch (now one helper,
`deterministicCandidateConfidence`, used by both); then the predicate decides. A valid confidence is never changed at ingress.
The merges still run their patch, which also replaces a valid AI number on the two ambiguity merges, as today.

Result: on the ambiguity merges a confidence-only gap is completed exactly as before (#294's test stays green, unchanged); on
the agree path the same entry, which made the response fail its schema, is completed with the same number. Alternatives:

| Option | Ambiguity merges | Agree path, honest list | Verdict |
|---|---|---|---|
| (a) Drop it at ingress, no repair | the confidence-only gap is dropped (#294 D3 lost; its test fails) | unchanged | rejected |
| (b) Let such an entry through ingress for the merges to repair | repaired | the entry reaches the response: schema ✗ again | rejected: not "every path sees a clean list" |
| (c) Move the whole patch to ingress (replace valid numbers too) | unchanged | **changed**: the AI's 0.85 for the resolved service becomes 1.0 | rejected: changes honest results |
| (d) **Repair only an invalid confidence at ingress; merges keep the patch** | unchanged | unchanged | chosen |

A direct caller of `validateAIResolvedResult` that passes no deterministic result gets no repair (the entry is dropped).

**D4. Text is bounded as #250 bounds it; a kept entry has four keys.** `domainKey` and `serviceType` are identifiers: cut to
`MAX_AI_IDENTIFIER_LENGTH` (64) by length alone (`boundAiText(..., { normalize: false })`), never trimmed, because the repair
and the merges' patch compare `serviceType` with the deterministic one by exact equality and a trim could turn a lookalike into
it (#250 D3's reason for `reason` and `code`). `matchedAlias` is the query's text: `boundAiText(..., MAX_AI_TEXT_LENGTH)` (one
line, best-effort masking, at most 500). A field that is empty once bounded makes the entry incomplete. Any other key is
removed (as `sanitizeAiOperationCandidates` does, #265). An entry with nothing to change is the same object, and a list with
nothing to change is the same array, so an honest answer is not copied and nothing is logged.

**D5. No list left means no key.** A value that is not an array (`null` included) is removed; so is a list with no entry left
and an AI-written `[]`, so that no path returns an empty list (the merges already never do, `setDomainCandidates`). `null` was
already omitted from the response (`:1867`). `[]` is the one well-formed value whose response changes (`candidates: []` becomes
no key); `candidates?.length` reads the same. Alternative: keep `[]` as written. Rejected: the issue asks that an empty result
mean no `candidates`, and it would be the only path returning one.

**D6. Logging: one ingress line; #294's merge line keeps its meaning.** When the check changes anything it writes one info
line, `AI domain candidates checked`, with `requestId`, `receivedType`, `receivedCount` (an array), `entriesInvalid`,
`entriesTrimmed`, `entriesBounded` and `confidenceRepaired`: types and counts, never text. Nothing is logged for an unchanged
list, `null` or `[]`.

#294's merge line (`Domain candidates incomplete`: the merge, the received type and count, and whether the other path's list
was returned) is required by that change's spec and pinned by its tests. After this change the kept side's AI list reaches the
merge already removed, so the merge cannot see what was there. The ingress therefore records what it removed entirely (a type
and a count) on the result under a symbol key, `AI_DOMAIN_CANDIDATES_REMOVED`, and `domainCandidatesForAmbiguity` reads it for
the kept side. This is the `HELD_AI_GUIDANCE` pattern (`:143`): an object spread copies it, so it follows the kept result; JSON
ignores it, so it never reaches the response, the audit row or a log. Only the merge knows the outcome (deterministic list or
none), so the line still has to come from there. Alternative: drop the merge line and rely on the ingress line. Rejected: it
loses which list an ambiguous answer returned, and it changes #294's spec and its tests (in a file another open PR edits).

**D7. No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`.** The check reads no knowledge-base content,
and the unit tests drive the real handler from the AI's raw text through `parseAIResponse`, the check, the merge and the
response, and validate it with the same schema the MCP SDK uses. The AI provider passes the model's text through unchanged, and
the REST route the stub test uses does not validate the output (`rest-api.ts:387`), so a phase could only repeat the unit
assertions (`tests/integration/CLAUDE.md`, "duplicates functionality already tested elsewhere"). The ninth phase's list is
complete with confidence 0.5 and is unchanged by this check.

## Risks / Trade-offs

- [A caller read an AI confidence outside [0, 1], or an AI-written `[]`] → now dropped, or no key. Mitigation: the documented
  range is 0-1, and an empty list and no key read the same with `candidates?.length`; changelog and pipeline doc say so.
- [The agree path now repairs a confidence-only gap instead of failing] → the number is the deterministic path's own, the one
  the ambiguity merges already use for that service. Mitigation: only reached for an entry that failed the schema before.
- [A hidden channel on the result] → the symbol holds a type and a count only, is never serialised, and is read by one function.
  Mitigation: the same pattern as `HELD_AI_GUIDANCE`; a test asserts that no candidate text reaches any sink.
- [A real identifier longer than 64 characters is cut] → the bound is #250's for every AI-written identifier, and every real
  service type is shorter (`safe-error-text.ts:140-146`). Mitigation: the deterministic candidates are never bounded.
- [Data drift between the ingress and the merges] → both use one predicate and one patch rule.

## Migration Plan

No migration: no stored data, schema or configuration changes. Rollback is reverting the commit; the only effects are the
response's `candidates` and two log lines.

## Open Questions

(none) The decisions above change no contract; D5 (`[]`) is the only change to a well-formed value and follows the issue's
wording.
