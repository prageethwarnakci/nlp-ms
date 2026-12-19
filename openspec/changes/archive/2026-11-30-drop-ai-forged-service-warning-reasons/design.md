## Context

See proposal.md for why. Current behaviour, all at `main` = `8a01493c` (line numbers move once the change
lands):

**The trust boundary today**

- The AI's parsed JSON is not a separate object from the result. `doIntentResolution` parses it
  (`src/tools/intent-resolution.ts:2271`), passes it through `validateAIResolvedResult` (`:2275`) and hands
  the returned object to the merge (`:2293`), which returns and mutates it.
- `validateAIResolvedResult` (`:525-645`) first calls `stripAiServiceFields` and logs the count
  (`:540`). That function (`src/tools/intent-reasoning-summary.ts:134-142`) deletes the four service-owned
  keys and drops every `warnings[]` entry whose `reason` is exactly `DETERMINISTIC_PATH_PARTIAL`
  (`isServiceOwnedWarning`, `:144-145`; `dropServiceOwnedWarnings`, `:147-157`). It edits the array in
  place and deletes the key when nothing is left. `logDroppedServiceWarnings` (`:164-168`) logs the reason
  name and the count, never an entry.
- After that, the AI's `warnings[]` goes through `sanitizeResolutionErrors` (`:576`), which drops only
  malformed entries (`isWellFormedResolutionError`, `:486-494`). A well-formed entry with any other reason
  reaches the merge and the caller unchanged.
- `applyReasoningFields` (`intent-reasoning-summary.ts:378-431`) calls `stripAiServiceFields` on the final
  result at its top (`:386`) and in its catch (`:425`), and appends the service's own
  `DETERMINISTIC_PATH_PARTIAL` as the last statement of its `try` (`:420-423`). The handler calls it once
  per request (`intent-resolution.ts:3844`).

**Every warning reason the service pushes** (the `reason` literal, with the site; all in
`src/tools/intent-resolution.ts` unless stated)

| Reason | Site | Gates dispatch (`:970-988`) |
|---|---|---|
| `LOCATION_DIVERGENCE` | `:755` | yes |
| `TARGET_QUALIFIER_UNPARSED` | `:882`, called at `:1885` and `:3561` | no |
| `TARGETS_DIVERGENCE` | `:920` | yes |
| `AI_VALUE_UNCORROBORATED` | `:934`, `:1029` | no |
| `CONSTRAINTS_DIVERGENCE` | `:1017` | yes |
| `PREFERENCE_DIVERGENCE` | `:1194`, `:1224`, `:1245`, `:1272` | yes |
| `ALIAS_COLLISION` | `:1439`, attached `:3390-3393` | no |
| `SPEC_PATTERN_COLLISION` | `:1452`, attached `:3390-3393` | no |
| `DOMAIN_AMBIGUITY_DIVERGENCE` | `:1667` | yes |
| `DETERMINISTIC_PATH_FAILED` | `:1828` | no |
| `AI_PATH_FAILED` | `:1843`, `:2237`, `:2263` | no |
| `OPERATION_DIVERGENCE` | `:1972` | yes |
| `LOCATION_NOT_GROUNDED` | `:2019` | yes |
| `AI_ONLY_UNCORROBORATED` | `:2060` | yes |
| `NL_DRAFT_OVERRIDDEN` (`code: SUBMIT_OVERRIDE`) | `:3639-3640`, copied at `:691-694` | no |
| `DETERMINISTIC_PATH_PARTIAL` | `intent-reasoning-summary.ts:268` | no |

No other module pushes a warning (`grep VALIDATION_WARNING\|KB_HYGIENE\|SUBMIT_OVERRIDE src packages`
finds only the sites above and `intent-reasoning-summary.ts:267`).

**What the AI is told to write.** The prompt is `prompts/intent-resolution.md`, the only prompt on the AI
resolution path. It instructs exactly two warnings. `AI_SEMANTICALLY_REASONED` (`:245`, `:281`, `:349`,
`:359`) is the one it shows with a reason. For the other it says "add a `SUBMIT_OVERRIDE` warning" (`:264`)
without saying whether that is the `code` or the `reason`. The service's own entry for the same condition
has `code: SUBMIT_OVERRIDE` and `reason: NL_DRAFT_OVERRIDDEN` (`:3639-3640`). `reconcileDraftFromRegex`
copies the service's entry into the merged result only when the target does not already have one with that
reason (`:691-694`), a dedupe that exists because both sides can write it. None of the fifteen reasons in D1, and
not `NL_DRAFT_OVERRIDDEN` either, appears anywhere in `prompts/` (`grep` for each name finds only the lines
above).

**Where the service's own decisions read the warnings already on the result.** These are why the order of
the strip matters:

- The provenance backstop adds `AI_ONLY_UNCORROBORATED` only when no gating warning is present yet
  (`:2056`). A forged gating entry on the AI's JSON therefore stops the service computing its own.
- The deterministic-partial builder skips when `DETERMINISTIC_PATH_FAILED` is present
  (`intent-reasoning-summary.ts:265`). A forged one stops the service computing the real note. D8 recorded
  this as the open consequence.
- Dispatch is withheld by any warning in `DISPATCH_GATING_WARNING_REASONS` (`:3982`, and `:4023` for the
  rewrite guidance); the gate reads `reason`, never `message`.
- The audit row copies `result.warnings` whole (`:3781`).

## Goals / Non-Goals

**Goals:**
- A caller, and the audit row, can read a warning with any of the service-owned reasons as written by the
  service: present only when the service computed it, as many times as it computed it, with the service's
  message.
- A forged entry can neither add a status note the service did not compute nor suppress one it did.
- Gating, `dispatch.ready`, the confirmation token and `guidance` are computed exactly as before from the
  service's own warnings.

**Non-Goals:**
- Dropping AI-written `errors[]` entries (a forged `CONFIDENCE_TOO_LOW` already drives
  `applyLocationGate`, `:3724`); a separate change if wanted.
- An allow-list of AI warning reasons, or dropping every AI-written warning (D2).
- Any change under `prompts/`, so `SUBMIT_OVERRIDE` and `NL_DRAFT_OVERRIDDEN` stay un-owned (D5).
- Any response field added or removed, any reason renamed or reworded, any change to
  `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA`, the REST shapes or the audit table.
- Stripping inside `mergeAIandRegexResults`: it is exported and unit-tested with hand-built AI results,
  and production always reaches it through `validateAIResolvedResult` (`:2275`).

## Decisions

**D1. Drop exactly the fifteen reasons the service computes and the AI is never asked for.** The set is the
sixteen rows of the table above minus `NL_DRAFT_OVERRIDDEN`: `OPERATION_DIVERGENCE`, `LOCATION_DIVERGENCE`,
`PREFERENCE_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `DOMAIN_AMBIGUITY_DIVERGENCE`,
`LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED`, `AI_VALUE_UNCORROBORATED`, `TARGET_QUALIFIER_UNPARSED`,
`DETERMINISTIC_PATH_FAILED`, `AI_PATH_FAILED`, `DETERMINISTIC_PATH_PARTIAL`, `ALIAS_COLLISION`,
`SPEC_PATTERN_COLLISION`. Each is computed from something the AI cannot see: the divergences and
`AI_VALUE_UNCORROBORATED` compare the AI's values with the deterministic path's (`:755`, `:920`, `:934`,
`:1017`, `:1029`, `:1194-1272`, `:1667`, `:1972`); `LOCATION_NOT_GROUNDED` and `AI_ONLY_UNCORROBORATED`
read the deterministic path's grounding status and the merge branch (`:2000-2071`); the two path-failure
reasons report which path failed (`:1828`, `:1843`, `:2237`, `:2263`); `TARGET_QUALIFIER_UNPARSED` scans
the query text with service regexes (`:868-891`); the two `KB_HYGIENE` reasons come from the knowledge
base (`:1439`, `:1452`). The AI has no basis to write any of them truthfully, and the prompt never asks it
to. `ALIAS_COLLISION` and `SPEC_PATTERN_COLLISION` are only ever attached to a deterministic result
(`:3480`), so an AI-resolved result never carries them from the service; dropping a forged one removes
nothing real. Matching is an exact string match on `reason`, as in D8, so case or spacing variants and
messages that merely contain a reason name are untouched.

**D2. Drop only the service-owned reasons, not every AI-written warning.** Alternatives:
- *Drop every AI-written warning.* Simplest, and it also closes any future forged reason. Rejected: the
  AI is instructed to write `AI_SEMANTICALLY_REASONED` (`prompts/intent-resolution.md:245`), which callers
  and the docs rely on, and which no other source produces; dropping it would remove real information and
  is a visible behaviour change the spec does not justify.
- *Allow-list the AI may write* (`AI_SEMANTICALLY_REASONED`, `SUBMIT_OVERRIDE`, `NL_DRAFT_OVERRIDDEN`) and
  drop everything else. Closes the future-reason gap too, but also drops AI notes under reasons nobody
  forbade (the existing unit files use `CUSTOM_AI_NOTE` as a pass-through case), which is wider than the
  evidence supports. Rejected as a bigger behaviour change than this follow-up should carry; the drift
  guard in D7 covers the future-reason gap instead.
- *Drop the service-owned set (chosen).* Smallest change that closes the gap the issue names, with the
  same exact-reason mechanism as D8.

**D3. Strip, do not overwrite or deduplicate.** Alternative: keep the AI's entry and let the service
replace its message, or skip adding its own when one exists (the existing `DETERMINISTIC_PATH_FAILED`
and gating checks already do the latter, which is the bug). Rejected: overwriting still lets a forged entry
exist when the service computed nothing, and skipping is exactly how a forgery suppresses a genuine
warning. Dropping before the service computes anything is the only option that leaves one entry per
computed warning and no entry otherwise.

**D4. Two scopes, one set: the AI's JSON is stripped of every service-owned reason, the final result only
of the reason not yet appended.** The strip in `validateAIResolvedResult` (`:540`) runs on the AI's JSON
before the merge appends anything, so the full set applies there. The two strips in `applyReasoningFields`
(`:386`, `:425`) run on the final result, which by then legitimately carries the service's own warnings of
every other reason; applying the full set there would delete the service's own gating warnings and make a
gated write dispatchable. They keep their D8 scope, `DETERMINISTIC_PATH_PARTIAL` only, which is the one
reason still to be appended after them (`:420-423`). So `stripAiServiceFields(aiJson, warningReasons)`
takes the set to apply, defaulting to the full set (its documented subject is the AI's JSON); the two call
sites in `applyReasoningFields` pass the narrow one. The narrow set is a subset of the full set, and a test
pins that and pins that the final-result strip keeps every other service reason. Alternatives:
- *Apply the full set at all three calls.* Simplest and wrong, as above. Rejected.
- *Drop the strip from `applyReasoningFields`, relying on `validateAIResolvedResult`.* The AI's JSON only
  reaches the result through `validateAIResolvedResult` today (`:2271-2293`), but D8 kept the second layer
  deliberately so no future path can skip the first, and existing tests pin it. Rejected as out of scope.
- *Strip inside the merge.* Rejected (Non-Goals): the merge is exported and tested with hand-built inputs,
  and the strip would still have to precede its first push.

**D5. Keep `AI_SEMANTICALLY_REASONED`, `SUBMIT_OVERRIDE` and `NL_DRAFT_OVERRIDDEN`, and every unknown
reason.** `AI_SEMANTICALLY_REASONED` is AI-owned by instruction. `NL_DRAFT_OVERRIDDEN` is also computed by
the service on the deterministic path (`:3639-3640`) and copied across only when the result lacks one
(`:691-694`), but when the deterministic path fails the service's entry is not carried over, so the AI's
own report may be the only one; and the prompt asks for a `SUBMIT_OVERRIDE` warning without naming the
reason (`:264`), so either string can be what the AI writes. Dropping them could remove a legitimate
signal, and making the service the sole owner needs a prompt change this task forbids. All three are
informational and non-gating. Recorded as an Open Question.

**D6. Gating is unchanged for every result the service itself gates.** Every gating warning the service
computes is pushed after the strip: in the merge (`:755`, `:920`, `:1017`, `:1194-1272`, `:1667`, `:1972`),
in the wrapper around it (`:2000-2071`, run by `mergeAIandRegexResults`, `:2073-2087`) and on the
regex-only returns (`applyLocationGroundingWarning` at `:2241`, `:2267`). Dropping a forged entry therefore
removes no condition the service computed. Two service decisions get *more* correct: the provenance
backstop's "no gating warning yet" check (`:2056`) now sees only the service's own warnings, so a forged
gating entry can no longer stop it adding `AI_ONLY_UNCORROBORATED`, and the partial builder's
`DETERMINISTIC_PATH_FAILED` check (`:265`) now sees only the service's own entry. `DISPATCH_GATING_WARNING_REASONS`
is not touched. The one intended consequence is that a result held back *only* by an AI-written gating
entry, with nothing the service computed behind it, is no longer held back: that gate carried no
verification (the AI wrote a status the service never checked), and it could previously be used to
withhold dispatch at will. It is listed under Risks and the Open Questions, and negative tests pin the
other direction (a genuinely gated result stays gated, including the AI-only write whose provenance gate
a forged entry used to suppress).

**D7. A drift guard, one test that classifies every warning reason literal in `intent-resolution.ts`.** A
service reason added later without being put in the set would reopen the gap silently. A unit test scans
`src/tools/intent-resolution.ts` for `code: 'VALIDATION_WARNING' | 'KB_HYGIENE' | 'SUBMIT_OVERRIDE'`
followed by `reason: '<LITERAL>'`, and fails unless each literal is in the service-owned set or in a short
named list of reasons the AI legitimately writes or that are deliberately shared (D5). A new warning
reason then forces a decision in the same change. Alternative: no guard. Rejected: the enumeration in this
design is the only protection otherwise, and it rots.

**D8. The helper's return type changes from a count to a count per reason, and the drop log is one line per
reason.** `stripAiServiceFields` returned the number of entries it dropped; with many reasons the log must
name which reason, so it returns `Record<reason, count>` (empty when nothing was dropped) and
`logDroppedServiceWarnings` emits one `warn` line per reason with exactly `{ requestId, reason, dropped }`,
the shape D8 of the earlier change already logged, and nothing when the record is empty. The reason in the
log is the set member that matched (an exact match), never a string the AI wrote, so no AI text can reach
the line. Alternatives: keep returning a total and log a list of reasons (loses the per-reason count and
changes the log shape existing tests read); log inside the helper (it has no logger and the module is
pure). The array is still edited in place, the `warnings` key is deleted when entries were dropped and none
remain, and an array with nothing to drop is untouched, as today.

**D9. The set lives in `intent-reasoning-summary.ts`, beside the strip.** It owns the trust boundary
already and `intent-resolution.ts` already imports from it (`:43-46`); importing the other way would add a
cycle (that module takes only types from `intent-resolution.ts`, `:31`). The comments that list the
reasons are updated (`:225-230`, `:530-539` of `intent-resolution.ts`, and the header and strip docs in
`intent-reasoning-summary.ts`), because they now describe the old, narrower strip.

## Risks / Trade-offs

- **[The AI legitimately writes one of the fifteen reasons]** The evidence says it is never asked to: no
  reason in the set appears in `prompts/`. A model could still emit one spontaneously, and that text is
  now dropped. → Mitigation: that output was an unprompted claim about a check the AI cannot perform; the
  drop log (reason and count) makes a non-zero rate visible; rollback is removing the reason from the set.
- **[A result gated only by an AI-written gating entry becomes dispatchable]** See D6. → Mitigation: the
  service computes every gating condition itself after the strip, so no genuinely gated result changes;
  unit tests assert that for each gating reason and for the AI-only write; flagged for the owner.
- **[The final-result strip is widened later by mistake]** Applying the full set there would delete the
  service's own gating warnings. → Mitigation: D4's two scopes are separate named constants, a unit test
  runs `applyReasoningFields` over a result carrying every service reason and asserts none is dropped, and
  a mutation check (widen the narrow set) is part of the tasks and must fail a test.
- **[Existing unit files pin the pass-through]** `intent-resolution-interpreted-query.test.ts` and
  `intent-resolution-deterministic-partial.test.ts` assert that AI-written `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED` entries are kept, and that `stripAiServiceFields` returns a number; two cases of
  `intent-resolution-ai-warning-sanitization.test.ts` use `LOCATION_NOT_GROUNDED` as an arbitrary
  well-formed AI warning. That pin was the recorded gap, not a requirement. → Mitigation: each is updated in the same change, listed in the
  report, and re-run; the AI-only dispatch tripwire file and the merge-level files must stay green without
  an edit.
- **[A new service reason is added without being classified]** → Mitigation: the D7 drift guard fails.
- **[`errors[]` can still carry a forged reason]** → Not addressed (Non-Goals); named as a follow-up.
- **[`SUBMIT_OVERRIDE`, `NL_DRAFT_OVERRIDDEN` and `AI_SEMANTICALLY_REASONED` text still comes from the
  AI]** → Accepted; unchanged from today, non-gating, and the docs already say the AI writes them.
- **[Audit rows differ from before for the same AI output]** A row no longer stores a forged entry. →
  Mitigation: intended; stored history is untouched and nothing reads these rows by reason.
- **[Log volume]** One line per distinct dropped reason, only when something is dropped, at most fifteen
  per resolution. → No mitigation needed.

## Migration Plan

None needed: no field, reason, schema or table changes. A caller never sees a difference unless the AI
wrote one of these reasons, in which case the entry is gone. Rollback is a revert of the source change;
nothing is stored by it, so there is no data to undo.

## Open Questions

- Should a result held back only by an AI-written gating reason stay held back? This design says no (D6:
  the entry carried no verification, and keeping it lets the AI withhold dispatch at will), consistent
  with D8 of the earlier change. If the owner wants AI-asserted gating honoured, the right answer is an
  explicit, named, service-validated AI signal, not a reused service reason.
- Should the prompt name the reason for the submit override (`NL_DRAFT_OVERRIDDEN`) so the service can own
  it and drop the AI's copy? That needs a prompt change and is out of scope here.
- Should the same drop cover AI-written `errors[]` entries whose reasons the service computes, starting
  with `CONFIDENCE_TOO_LOW` (which feeds `applyLocationGate`)? Separate change; it touches resolution
  control flow, not only reported warnings.
