## Context

See proposal.md for why. Current behaviour, all at `main` = `bfa91354` (line numbers move once the change
lands). Everything below was read from the code, not assumed.

**How the service detects the two inputs (the evidence the task asks for first)**

- *The caller's explicit `submit`.* It is `args.submit` of the tool call (`handleResolveIntentTool`,
  `src/tools/intent-resolution.ts:3807`), a `z.boolean().optional()` (`:74-77`), passed unchanged to
  `doIntentResolution` (`:3814`) and from there to `intentRegexResolution` (`:2184`, `:2200`, `:2231`).
  Nothing about it needs the AI.
- *"The NL text asks for a draft".* It is one regular expression over the query text,
  `/\b(draft|save\s+as\s+draft|create\s+draft|make\s+draft)\b/i` (`:3647`). The same four phrases are the
  whole definition everywhere else: the tool description says it "Detects draft intent from NLP keywords"
  (`:60-61`), the input schema says "draft keywords → false, otherwise true" (`:74-77`), and the prompt says
  "Detect draft keywords in NL: "draft", "save as draft", "create draft", "make draft"" (`prompts/
  intent-resolution.md:260-261`). No source gives the AI a non-keyword meaning of "draft".
- *The service already treats the regex as authoritative for it.* `reconcileDraftFromRegex` (`:688-707`)
  overwrites the AI's `requestBody.submit` from the deterministic result, and sets or **deletes** the AI's
  `draftDetectedInNLP` from it (`:701-702`); its own comment says "The submit flag is deterministic (NLP
  draft keyword + explicit override precedence), so the regex path is authoritative for it" (`:681-687`).
  The AI owns "the *semantic* resolution (spec/service/location/targets)", not this.

So both inputs are available to the service on every path, from the request alone: draft detection is fully
deterministic, and no part of it depends on the AI's reading. That is the condition for proceeding rather
than stopping (task: "When to stop"). The one place the AI's reading could differ is covered by Risks.

**Who writes the warning today, per path** (`submit` true and the text has a draft keyword)

| Path | Result | Override warning today |
|---|---|---|
| Both resolved | merged AI result | the service's, copied by `reconcileDraftFromRegex` unless the AI already wrote a `NL_DRAFT_OVERRIDDEN` (`:704-707`); the AI may also write one under another reason, which the dedupe does not see |
| AI resolved, deterministic failed | `aiResult` plus `DETERMINISTIC_PATH_FAILED` (`:1826-1847`), returned before `reconcileDraftFromRegex` is called (`:1867`) | only if the AI wrote it (the prompt asks, `prompts/intent-resolution.md:264`); the service writes none |
| AI failed or unresolved, deterministic resolved | the deterministic result (`:1850-1861` in the merge; `:2240-2282` when the AI call rejects or reports failure) | the service's, from the builder (`:3649-3657`) |
| No AI provider | the deterministic result (`:2181-2187`) | the service's, from the builder |
| Both failed | unresolved result | none from the service (the builder returns before the draft detection, `:3633-3641`) |

The deterministic builder pushes it only on the path that builds an Intent body: `intentRegexResolution`
returns before that point for read and destructive operations, specification activation and authoring
(`:3288-3295`, `:3323-3331`, `:3433-3435`), and for every failure (`:3375`, `:3412`, `:3477`, `:3633-3641`), so a result without that body never carried it. Every
result it does build carries `requestBody.submit` as a boolean (`:3678`); the specification bodies carry no
`submit` (`src/tools/spec-body-builder.ts`).

**The trust boundary today** (see the archived change `drop-ai-forged-service-warning-reasons`, design D1,
D4, D5, D8)

- `validateAIResolvedResult` calls `stripAiServiceFields` on the AI's JSON before anything else (`:553`),
  also for an unresolved answer (its `if (!aiResult.resolved) return` is later, `:595`), with
  `SERVICE_OWNED_WARNING_REASONS` (`src/tools/intent-reasoning-summary.ts:140-158`): fifteen reasons,
  matched on `reason` alone, whatever the entry's `code`, `message` or shape (`:191-223`, and the archived
  spec's "dropped on its `reason` alone"). `NL_DRAFT_OVERRIDDEN` is deliberately not in it (`:134-138`; the
  comment blocks at `intent-resolution.ts:224-237` and `:548-551` say the same).
- The two strips of the final result in `applyReasoningFields` (`intent-reasoning-summary.ts:455`, `:494`)
  use only `POST_MERGE_WARNING_REASONS` (`:166`), because the final result legitimately carries the
  service's own warnings of every other reason.
- `NL_DRAFT_OVERRIDDEN` is not in `DISPATCH_GATING_WARNING_REASONS` (`intent-resolution.ts:983-994`, eight
  reasons); dispatch reads that set (`:3995`) and the confirmation body is built from the operation and the
  request body only (`:4012`), never from `warnings`.
- The caller's `submit` is not in the audit row; `result.warnings` is (`:4044`, `buildResolutionAuditData`).

**What the AI is told.** `prompts/intent-resolution.md:264` ("Submit precedence"): "...If an explicit
`submit: true` contradicts an NL draft request, still set `draftDetectedInNLP: true` and add a
`SUBMIT_OVERRIDE` warning." The user message built in `doIntentResolution` (`:2205-2210`) adds, for an
explicit value, "if it contradicts an NLP draft request, still set draftDetectedInNLP and note the
override". That second place is code, not a file under `prompts/`, and it is the other instruction to write
the report. Neither names the reason `NL_DRAFT_OVERRIDDEN`, which appears nowhere under `prompts/`.

**Who else reads the warning.** No integration test asserts on `NL_DRAFT_OVERRIDDEN` or `SUBMIT_OVERRIDE`
(`grep` over `tests/integration`: none); the one integration test that sends `submit: true` with a draft
keyword (`tests/integration/tools/intent-edge-cases-1.test.ts:308-320`) asserts `draftDetectedInNLP` and
`requestBody.submit`, not the warning. Unit tests that read it are listed in tasks.md. No repository rule
requires an eval for a prompt change (checked `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, the PR template
and the workflows; `eval/datasets` and `eval/configs` are empty, and `src/evaluation/` holds on-demand
scripts that measure tool-loop iterations and operation classification, not this).

## Goals / Non-Goals

**Goals:**
- The override warning, when the condition holds, is written by the service on every path that returns a
  resolved result with a request body, once, with the service's text, independently of whether the
  deterministic path succeeded.
- A caller and the audit row see no AI-written `NL_DRAFT_OVERRIDDEN`: the reason is service-owned like the
  other fifteen.
- The AI is no longer told to write it, and is still told to set `draftDetectedInNLP` and to apply the
  submit-precedence rule exactly as before.
- Gating, `dispatch.ready`, the confirmation token, `guidance`, the result schema and the REST shapes are
  unchanged.

**Non-Goals:**
- Changing what `requestBody.submit` or `draftDetectedInNLP` hold on any path (including imposing the
  caller's value on an AI-only body, Open Questions 1).
- Fixing the `?? true` default in `applyLocationGate` (Open Questions 2).
- Dropping AI-written `errors[]` entries, an allow-list of AI warning reasons, or any change to what gates
  dispatch.
- Changing the override message text or the reason and code names.

## Decisions

**D1. The service computes the warning in one pure builder and one post-resolution step, and keeps its two
existing writers.** Two exported functions in `intent-resolution.ts`: `nlRequestsDraft(intent)` (the regex
of `:3647`, moved out of the builder so there is one definition) and `buildSubmitOverrideWarning(intent,
submit)` (returns the service's warning, with exactly the code, reason, message and `httpStatus` of `:3650-
3657`, when `submit === true` and the text asks for a draft, otherwise `undefined`). The deterministic
builder calls them in place of its inline code, so its output is byte-for-byte what it was. A new
`applySubmitOverrideWarning(result, intent, submit, logger, requestId)` runs in `handleResolveIntentTool` after the
location gate and the request-body strippers and before `applyReasoningFields` (so after the result is final and
before dispatch is decided):
it does nothing unless the builder returns a warning, the result is resolved, and its `requestBody.submit`
is a boolean; it then adds the warning unless the result already has one with reason `NL_DRAFT_OVERRIDDEN`.
`reconcileDraftFromRegex`'s copy (`:704-707`) stays as it is. Alternatives:
- *Keep it AI-writable (status quo).* Cheapest, and it keeps the gap: a forged or spurious report cannot be
  dropped, and the AI-only path depends on the model following one sentence.
- *The AI keeps writing it and the service overwrites or dedupes.* It still lets the AI add a report when
  the condition does not hold (nothing removes it), and the dedupe already exists (`:704-707`) and does not
  catch a report under another reason. Ownership without a drop is not ownership.
- *The service computes it and the prompt is left alone.* The strip would then drop what the AI is told to
  write: a standing instruction the pipeline always discards, and a prompt that contradicts the contract
  the next reader sees. Rejected.
- *Compute it inside the merge's AI-only branch (`:1826`).* It misses the paths that do not go through that
  branch (the location gate's replacement result, `:3817`; the AI-rejected and AI-failed returns,
  `:2240-2282`), needs `submit` threaded through an exported function that many tests call positionally,
  and would put the same logic in three places.
- *Delete the builder's emission and the merge's copy so the new step is the only writer.* One writer is
  tidier, but `intentRegexResolution` and `mergeAIandRegexResults` are exported and have tests that pin their
  own output (`tests/unit/tools/intent-resolution.test.ts:409-423`,
  `tests/unit/tools/intent-resolution-merge.test.ts:1917-1928`), and the verification pass uses the
  builder's result. All writers are the service and share one builder, so the text cannot drift; the cost of
  keeping them is one idempotence check. Rejected as wider than the evidence needs.

**D2. When the warning is due.** Exactly when all four hold: the caller passed `submit: true` (not `false`,
not omitted, not any other value); the query text matches the draft pattern; the result is `resolved:
true`; and `result.requestBody.submit` is a boolean. The last two are not new conditions: the deterministic
builder, the only service writer today, runs only on a path that returns a resolved Intent body carrying a
boolean `submit` (see the context above), so "resolved with a boolean `submit`" is the same reach for an
AI-sourced result. Where the condition does not hold the step changes nothing, which keeps every existing
result as it was: a read or destructive operation, a specification body, an unresolved result, and an AI
body with no boolean `submit` carry no lifecycle for the caller's value to override. `submit: false` with a
draft keyword is not an override (the explicit value agrees with the text) and writes no warning, as today.
The message is the service's existing one, which says "forcing Acknowledged", and is not changed.

**D3. Prompt change: one sentence, and the user-message phrase.** In `prompts/intent-resolution.md:264`
only the last sentence changes.

Before: "If an explicit `submit: true` contradicts an NL draft request, still set `draftDetectedInNLP: true`
and add a `SUBMIT_OVERRIDE` warning."

After: "If an explicit `submit: true` contradicts an NL draft request, still set `draftDetectedInNLP: true`;
do not add a warning for the override, the service reports it."

Why behaviour is unchanged: the first two sentences of the paragraph (the precedence rule and the
inference when `submit` is absent) are untouched, and the AI still sets `draftDetectedInNLP: true` and still
uses the explicit value for `requestBody.submit`; only the optional report moves to the service, which wrote
the same warning already on the deterministic path. The sentence says "do not" because an unprompted model
improvises (the reason the shape-filter in `sanitizeResolutionErrors` exists, `:512-523`), and a short
negative is cheaper than a stray entry. In the user message (`:2209`) the phrase " and note the override" is
removed; "still set draftDetectedInNLP" stays. Neither edit names `SUBMIT_OVERRIDE` or `NL_DRAFT_OVERRIDDEN`.
Alternative: remove the clause with no negative. Rejected for the reason above; the contract test pins both
the removal of the instruction and the presence of the two kept behaviours.

**D4. `NL_DRAFT_OVERRIDDEN` joins `SERVICE_OWNED_WARNING_REASONS`; the narrow post-merge set is unchanged.**
The strip at the AI boundary now drops it like the other fifteen, before the merge appends anything, so a
forged entry can neither stand in for the service's nor appear when the service computed none, and the
service's own survives and is not duplicated (the step adds only when none is present, the merge copy only
when none is present). The two strips of the final result keep `POST_MERGE_WARNING_REASONS`
(`DETERMINISTIC_PATH_PARTIAL` only), because the final result now carries the service's own override
warning; applying the full set there would delete it (the hazard recorded in archived D4), and the test that
runs `applyReasoningFields` over a result carrying every service reason except the partial one covers it
once the new reason is in that list. The drift guard (archived D7) loses its "shared with the AI" list: every
literal `intent-resolution.ts` pushes must now be service-owned.

**D5. The `code` field does not decide ownership; the `reason` alone does.** The archived requirement says an
entry is dropped "on its `reason` alone, whatever its `code`", and every consumer (the dispatch gate,
`DETERMINISTIC_PATH_PARTIAL`'s guard, the docs) reads `reason`, never `code`. So an AI entry with reason
`NL_DRAFT_OVERRIDDEN` is dropped whatever its `code` (including `VALIDATION_WARNING`), and an AI entry with
`code: 'SUBMIT_OVERRIDE'` and any other reason, or with the reason `SUBMIT_OVERRIDE` (the likeliest
spelling under the old prompt, which named neither field), is an AI note under a reason the service does not
know: it passes through like `CUSTOM_AI_NOTE`, and the result still carries exactly one `NL_DRAFT_OVERRIDDEN`.
Tests pin all three. Alternatives:
- *Also drop any entry whose `code` is `SUBMIT_OVERRIDE`.* Closes the spelling gap, but adds a second
  dimension to a mechanism that is deliberately one exact string, and the narrow final-result scope would
  then need an empty code set or it deletes the service's own entry (the archived D4 hazard, now with two
  sets to keep apart). It would also catch only some shapes (the reason `SUBMIT_OVERRIDE` under
  `VALIDATION_WARNING` still passes), so it is partial protection for real machinery.
- *Also drop the reason `SUBMIT_OVERRIDE`.* It is not a reason the service computes, so it does not belong
  in a set defined as the reasons the service computes (D1 of the archived change); and with the prompt no
  longer asking for it the AI has no reason to write it.
The spelling the old prompt invited can still appear from a model that ignores the new sentence; it is
visible, non-gating and attributed to the AI, not a claim to be the service's reason.

**D6. Idempotence and order.** `applySubmitOverrideWarning` never adds a second entry (it checks the reason
first) and never removes one. The service's own entry from the deterministic path or the merge copy is
therefore left where it is; an AI-only result gets the service's entry appended after
`DETERMINISTIC_PATH_FAILED`, where the AI's own used to come first. `warnings[]` has no ordering contract
(the existing tests that read it compare by reason or with `arrayContaining`; the new tests do the same), and
the position of the entry is not read by dispatch, which reads reasons only.

**D7. Logging.** The existing boundary log (reason and count, never the entry) now also fires for a dropped
`NL_DRAFT_OVERRIDDEN`. The new step logs one `debug` line when it adds the warning, with `requestId` only:
no query, no `submit` text and nothing from the AI.

## Risks / Trade-offs

- **[A model reads "draft" beyond the four keywords and an AI-only result loses its report]** On the
  AI-only path the AI's `draftDetectedInNLP` is its own reading and is left as it is; the service's warning
  uses the keyword pattern. If the AI reads a draft request the pattern misses (an inflected form such as
  "drafting"), the old AI-written report is gone. → Mitigation: every definition of the condition is keyword
  based (context above); on the both-paths-resolved branch the service already overwrites the AI's reading
  with the regex's (`:701-702`); so this makes the AI-only path consistent with it rather than changing a
  contract. Recorded as Open Question 3.
- **[An AI-only body with no boolean `submit` gets no report]** The AI is told to set `requestBody.submit`
  (`prompts/intent-resolution.md:264` and the output example); a body without it has no lifecycle for the
  caller's value to override, and the AI-written report in that case was unverifiable. → Mitigation: the
  deterministic builder always sets it, so no existing deterministic result changes; the contract test pins
  the prompt's rule.
- **[The final-result strip is widened later and deletes the service's override]** → Mitigation: archived
  D4's two named sets are kept; a unit test runs `applyReasoningFields` over a result carrying every
  service reason but the partial one (now including this one) and asserts none is dropped; the mutation
  check "apply the full set at the final-result strips" must fail a test.
- **[The changed prompt meets a live model only in CI]** No unit test can show how a model behaves, and no
  eval rule or cluster is available here. → Mitigation: the service no longer depends on the AI for this
  warning, so a model that still writes one is dropped at the boundary and the result is unchanged; the
  contract test pins the rendered prompt; the existing CI integration jobs run the real model and none
  asserts on this warning.
- **[A new service reason is added without being classified]** → Mitigation: the drift guard (archived D7)
  fails, and with this change it has no exemption list.
- **[The warning is now computed for results the AI wrote that previously carried none]** An AI-only result
  with `submit: true` and a draft keyword that the AI did not report now carries the service's report. This
  is the intended fix; it is non-gating and additive. → Mitigation: the truth-table tests pin it, and the
  changelog says so.
- **[A model that still writes the old spelling]** See D5; non-gating, AI-attributed, not counted as the
  service's reason.
- **[Audit rows differ for the same AI output]** A row no longer stores an AI-written override and does
  store the service's for an AI-only result. → Mitigation: intended; stored history is untouched and nothing
  reads these rows by reason.

## Migration Plan

None needed: no field, reason, schema or table changes. Rollback is a revert of the source and prompt change;
nothing is stored by it, so there is no data to undo. A caller's view changes only as listed under
Contract in proposal.md.

## Open Questions

1. On an AI-only result the body's `submit` comes from the AI. `reconcileDraftFromRegex` imposes the
   regex's value only when the deterministic path resolved (`:692-699`). Should the service impose the
   caller's explicit `submit` on an AI-only body, so the warning's "forcing Acknowledged" is true by
   construction? Out of scope (it changes a body, not only a warning); the owner decides.
2. `applyLocationGate` re-runs the deterministic path with `result.requestBody?.submit ?? true` (`:3754`),
   not the caller's value, so a draft query with no explicit `submit` that reaches that rescue resolves with
   `submit: true` and the override warning ("submit:true was provided"). That is today's behaviour and this
   change leaves it (the new step adds nothing where an entry exists, and does not remove one). Should it use
   the caller's `submit` instead? A separate bugfix.

   Update 2026-11-30: this item, and the Non-Goal above that leaves the `?? true` default in
   `applyLocationGate` alone, no longer describe `main`. PR #230 (`792456b0`, merged after this change was
   reviewed; archived as `2026-11-30-location-gate-rescue-keeps-merge-warnings`) made `applyLocationGate`
   take the caller's `submit` and pass it to the deterministic re-run, which is the separate bugfix this item
   asked for: at `8b4a8814` the function is `src/tools/intent-resolution.ts:3826` with the caller's `submit` as
   its third parameter, and its call site at `:3980` passes it. This change itself still did not touch the
   gate. The rest of this document is unchanged and stays a snapshot at `bfa91354`.
3. Is the keyword pattern the intended full definition of an NL draft request, or should inflected forms
   ("drafts", "drafting") count? Changing it changes `draftDetectedInNLP` and `requestBody.submit` too, so it
   is its own change.
4. Should an unresolved result with `submit: true` and a draft keyword say so? Today it does not on the
   service side, and this design keeps that: there is no submission for the explicit value to override.
