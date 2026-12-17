## Context

See `proposal.md` for the symptom. Line numbers are at `HEAD ea4953af`, re-read for this change, before its own edit. The rule
this change builds on for `guidance` (the service's sentence wins; an AI-written one is held aside in `HELD_AI_GUIDANCE` and
returned only where the service writes none) is the owner's, from #270, implemented by `service-guidance-wins-over-ai-guidance`
(#272) and extended by `copy-deterministic-guidance-on-ai-ambiguity` (#277). It is not re-opened here.

### Item 1: where the domain candidates of an ambiguous result come from

`mergeAIandRegexResultsInner` (`src/tools/intent-resolution.ts:1990`) has two branches that return an ambiguous result:

| Branch | When | Kept side (`chosen`) | Other side |
|---|---|---|---|
| Divergence (PRD #68), `:2027-2103` | exactly one path is ambiguous and the other resolved | the confident result (`:2033`) | the ambiguous one |
| Hard block, `:2105-2184` | every other case with an ambiguous path | the AI's if the AI is ambiguous, else the deterministic (`:2110`) | the other path |

Both branches do the same three steps on `candidates`, in this order:

1. Fallback: if the kept side has no list (`!chosen.candidates?.length`), take the other side's (`:2035-2037`, `:2115-2118`).
2. Deterministic-confidence patch: if the deterministic path resolved a service type, the candidate for that type gets the
   deterministic path's number (`:2070-2078`, `:2127-2135`).
3. Completeness filter: keep entries whose `domainKey`, `serviceType`, `matchedAlias` are non-empty strings and whose
   `confidence` is a number; an empty result becomes `undefined` (`:2082-2091`, `:2164-2173`).

The divergence branch then names the contested services from what is left (`formatContestedServices`, `:2092`, `:1970`).

The deterministic candidates are always complete (`selectDomainContext` builds them, `:3475`, `:3565`). The AI's are not
checked anywhere before step 3: `validateAIResolvedResult` (`:613`) cleans `operation.candidates` (`:671-688`) but not the
top-level `candidates`. So step 1 asks "does the kept side have a list?" while step 3 asks "is any of it complete?", and an AI
list that passes the first and fails the second ends with no candidates. Step 3 also assumes an array of objects: a string
throws at `.filter` and a `null` entry throws at `c.domainKey`, and the handler's catch (`:4652-4655`) turns that into
`UNEXPECTED_ERROR` with the exception text.

### Item 2: the M4 renegotiation branches

`handleResolveIntentTool` (`:4375`) runs one `if / else if` chain on the merged result (`:4485-4571`):

| Branch | Condition on refinement | `guidance` |
|---|---|---|
| Ambiguous operation, `:4485` | `!refinementNeeded` | only when unset (`:4495`) |
| `OPERATION_UNDETERMINED`, `:4517` | `!refinementNeeded && !ambiguous` | always (`:4521`), but the branch never runs on a blocked result |
| `TARGET_DRAFT_REQUIRED`, `:4527-4537` | none | always (`:4534-4536`) |
| `TARGET_ID_REQUIRED`, `:4557-4570` | none | always (`:4569`) |

`guidance` holds service text only at this point (the AI's is held, `:713-726`), and the AI's held sentence is released after
the last service writer, only if `guidance` is still unset (`releaseHeldAiGuidance`, `:4364`, called `:4642`). The service
sentences that can stand on a blocked result when the M4 block runs are the deterministic path's domain-ambiguity sentence
(`:3903-3913`, with `ambiguous: true`) and its service-type sentence (`:4014`, `refinementNeeded` only), copied onto the AI's
result by the merges (`:2050-2052`, `:2149-2151`, `:2234-2236`). The missing-intent and too-brief sentences (`:2634`, `:2649`)
carry the `unknown` operation, which neither id-required branch matches. The deterministic failures that carry no sentence
(`LOCATION_NOT_PROVIDED`, `SPEC_NOT_FOUND` `:4010`, `KB_UNAVAILABLE`, `CONFIDENCE_TOO_LOW`) leave `guidance` unset.

### Observed (handler-level probe on `ea4953af`)

Shared scripted-AI harness; "two services" is `surgical slice with load balancing in Sydney` with the harness's second domain,
so the deterministic path is domain-ambiguous with two complete candidates. "Incomplete" is `[{ no matchedAlias },
{ confidence: 'high' }]`.

| # | Case | `candidates` before | `guidance` before |
|---|---|---|---|
| 1a | AI ambiguous, list incomplete; deterministic ambiguous | **absent** | domain sentence |
| 1b | AI ambiguous, list complete | the AI's | domain sentence |
| 1c | AI ambiguous, one complete entry of two | that one entry | domain sentence |
| 1d | AI ambiguous, `candidates: "two services"` | **call fails, `UNEXPECTED_ERROR`** (`chosen.candidates.filter is not a function`) | none |
| 1e | AI ambiguous, `candidates: [null]` | **call fails, `UNEXPECTED_ERROR`** (`Cannot read properties of null`) | none |
| 1f | AI ambiguous, list incomplete; deterministic failed (no candidates) | absent | none |
| 1g | AI resolved with an incomplete list; deterministic ambiguous (divergence) | **absent**, and the warning says "a competing service" | domain sentence |
| 1h | AI resolved with a complete list; deterministic ambiguous (divergence) | the AI's | domain sentence |
| 2a | AI ambiguous, operation `getIntent` (no id); deterministic ambiguous | complete | **the id sentence** |
| 2b/2c | the same with `submitExistingDraft` / `authorSpecDraft` | complete | **the draft-id sentence** |
| 2d | AI resolved `getIntent` (no id); deterministic ambiguous (divergence) | complete | **the id sentence** |
| 2e | AI ambiguous `getIntent`; deterministic failed with `errors` only | complete | id sentence (no service sentence was set) |
| H9 | `show the surgical slice with load balancing intent in Sydney`, AI fails | deterministic | **the id sentence** |
| H11 | `submit the surgical slice with load balancing draft in Sydney`, AI fails | deterministic | **the draft-id sentence** |
| H1 | `what is the status of intent`, AI fails (`refinementNeeded`, `LOCATION_NOT_PROVIDED`) | none | id sentence (none was set) |
| S2 | `delete the intent in Sydney`, AI fails (resolved, not blocked) | none | id sentence |

In every 2x/H row `renegotiationNeeded: true`, the reason shown, and `dispatch: { ready: false }`.

Two more observations bear on the decisions:

| # | Case | Result |
|---|---|---|
| P1 | `show intent int-1234 for the surgical slice with load balancing in Sydney`, AI fails | `resolved: true`, not ambiguous, `dispatch.ready: true` |
| P2 | `delete intent int-1234 for ...` (same) | `resolved: true`, dispatch-ready with a token |
| P3 | `submit draft intent abc-123 for the surgical slice with load balancing in Sydney`, AI fails | still ambiguous, refinement needed |
| P7 | `submit spec draft ispec-001 for surgical slice with load balancing`, AI fails | still ambiguous, refinement needed |
| F1-F3 | the AI writes an incomplete top-level `candidates` on a result that is not ambiguous (both agree; only the AI resolved; both failed) | the list reaches the response unchecked and the response fails `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` |

## Goals / Non-Goals

**Goals**
- An ambiguous result carries complete domain candidates whenever either path found one, in both ambiguity merges.
- An AI-written top-level `candidates` that is not a list, or holds a non-object, never fails the call on those two merges.
- A blocked result whose operation needs a target id keeps the service sentence it already carries.
- Every outcome the issue lists as unchanged stays unchanged (see `proposal.md`, "Unchanged").

**Non-Goals**
- The AI's top-level `candidates` on the paths that are not ambiguity merges (F1-F3). It reaches the response unchecked and
  fails the output schema there. A clean fix checks it once at ingress (`validateAIResolvedResult`), which would also change
  the patch's "repair" of a candidate (D3); that is a separate change, reported as a follow-up.
- The conditions of the M4 branches: #295 changes the `TARGET_ID_REQUIRED` condition (`target.id`). Only the two `guidance`
  assignments change here.
- `renegotiationNeeded`, `renegotiationReason`, `dispatch`, the dispatch gate, any warning, the schemas, the REST paths.
- The precedence rule for AI-written guidance (#270, #277): unchanged.

## Decisions

**D1. Item 1: one helper picks the candidates for both merges, the kept side first.**

```ts
function domainCandidatesFor(kept: unknown, other: unknown, regexResult: IntentResolutionResult, ...log): IntentCandidate[] | undefined
// for each list in [kept, other]: if it is an array, drop non-objects, apply the deterministic-confidence patch,
// keep the complete entries; return the first non-empty result, else undefined
```

It replaces the fallback, patch and filter of both branches. Alternatives:
- Move the filter above the fallback in each branch (the issue's wording, "filter before choosing"). Rejected as written: the
  patch sits between them today and can complete a candidate whose only gap is its `confidence` (D3), so filtering first would
  drop it. Filtering *with* the patch, per list, is the same idea without that change.
- Merge the two lists (complete entries of both). Rejected: a list with one complete entry is returned alone today (1c), and a
  merge would mix the AI's numbers with the deterministic path's in one list.

**D2. Item 1 covers the divergence branch too.** The issue names the hard block (`:2105`). The divergence branch runs the same
three steps in the same order and has the same gap through the handler (1g: no candidates, and the gating warning names "a
competing service" instead of the two services). One helper fixes both and removes the duplicated filter. Alternative: fix the
hard block only and file the divergence as a follow-up. Rejected: same defect, same lines of code, no other unit touches them
this round.

**D3. Item 1 keeps the deterministic-confidence patch where it is relative to the filter: before it.** Today a candidate with a
string `confidence` for the service type the deterministic path resolved is completed by the patch and kept. The helper applies
the patch to each list before keeping complete entries, so that is unchanged (pinned by a control test). The patch reads
`regexResult` only, as before.

**D4. Item 1 treats a non-array list and a non-object entry as incomplete.** They make the call fail today (1d, 1e). The
helper must decide "does this list have a complete entry?" anyway; answering "no" for them gives the fallback. Alternative:
leave them to throw. Rejected: it is the same malformed-AI-candidates defect, worse (no result at all), and the exception text
reaches the caller.

An empty result removes the key (`setDomainCandidates`) instead of leaving `candidates: undefined` or an AI-written `[]` on
the result; the response is the same in both cases (no candidates).

**D5. Item 1 logs a fallback with a type and a count only.** One info line, `Domain candidates incomplete`, with `requestId`,
`merge` (`hard-block` or `divergence`), `receivedType`, `receivedCount` (for an array) and `outcome` (`other-path` or `none`),
only when the kept side had a value and none of it was complete. No candidate text (it is AI-written). Nothing is logged in the
common case where the kept side simply has no list.

**D6. Item 2: keep a service sentence on a blocked result; write the id sentence otherwise.** In both id-required branches:

```ts
if (!blockedForRefinement(gatedResult) || !gatedResult.guidance) gatedResult.guidance = <the sentence as today>;
```

with `blockedForRefinement` = `refinementNeeded || ambiguous` (the owner's default in #294, the same two flags the
`OPERATION_UNDETERMINED` branch checks). Alternatives:

| Option | 2a / H9 (ambiguous, domain sentence set) | H1 (blocked, no sentence set) | Verdict |
|---|---|---|---|
| (a) **Keep a sentence already set when blocked** (chosen) | domain sentence | id sentence | the owner's default |
| (b) Append the id sentence to the existing one | domain sentence + id sentence | id sentence | recorded: one round for both clarifications; but builds one guidance from two service sentences, which nothing in the service does today. Open Question 1 |
| (c) Skip the assignment whenever blocked | domain sentence | **no service sentence** (the AI's held one, or none) | rejected: H1-type results (a deterministic failure with `errors` only, the common case) would lose their only sentence |
| (d) Check `ambiguous` only | domain sentence | id sentence | differs from (a) only for a non-ambiguous blocked result carrying the service-type sentence (`:4014`), which needs a knowledge-base domain with a specification and no default service type (none in the harness). Recorded under Open Question 1 |

`renegotiationNeeded`, `renegotiationReason` and `dispatch` are set as today in every case, so a caller that reads
`renegotiationReason` still learns that an id is missing. The branches' log lines are not changed: the M4 diff is kept to the
two `guidance` assignments, so that #295's change to the `TARGET_ID_REQUIRED` condition rebases on it without conflict, and the
response itself shows which sentence was kept. Option (d) is indistinguishable from (a) through the harness (a mutation to (d)
fails no test), which is why it is an open question rather than a tested decision.

**D7. No new phase in `tests/integration/tools/ai-stub-resolve-intent.test.ts`.** Both changes are in code that does not read
the knowledge base's content (the merge and the M4 chain), and the unit tests drive them through the real handler. The ninth
phase's path is not changed by either item: its AI list is complete (no fallback) and its operation is not one that needs an
id. A tenth phase would duplicate the unit tests (`tests/integration/CLAUDE.md`, "duplicates functionality already tested
elsewhere"). The live-AI assertion of #286 (`tests/integration/tools/intent-edge-cases-1.test.ts`, candidates present on the
two-service intent) is the integration check that benefits.

## Risks / Trade-offs

- [A caller relied on the id sentence on a blocked ambiguous result] → it now reads the ambiguity sentence. Mitigation:
  `renegotiationNeeded: true` and `renegotiationReason` are unchanged, so the machine-readable signal is the same; the
  changelog fragment and the pipeline doc say so.
- [For a read or delete, the id alone clears the deterministic ambiguity (P1, P2)] → keeping the ambiguity sentence can cost
  the caller one round there (clarify the service, then be asked for the id). Mitigation: `renegotiationReason` says
  `TARGET_ID_REQUIRED`; Open Question 1 asks the owner whether to append (option b) for that branch.
- [The fallback returns the deterministic candidates where the AI's had none complete] → their numbers are the deterministic
  path's (1.0 for an exact alias) rather than the AI's. Mitigation: that is what an absent AI list already gets (the #286
  contract tests); the AI's list is still preferred whenever it has a complete entry.
- [Data drift between the two duplicated blocks] → removed: both merges call one helper.

## Migration Plan

No migration: no stored data, schema or configuration changes. Rollback is reverting the commit; the only effects are the
response fields above.

## Open Questions

1. (Owner) For `TARGET_ID_REQUIRED` on a blocked ambiguous result, keep the ambiguity sentence (chosen, the issue's default) or
   append the id sentence to it (option b)? P1/P2 show that on the deterministic path the id alone clears the ambiguity for a
   read or delete, so the id sentence is the one that gets that caller to a dispatchable request in one round; for a draft
   operation it does not (P3, P7). The same question covers option (d). Until decided, the default stands; changing it is one
   condition in each branch.
