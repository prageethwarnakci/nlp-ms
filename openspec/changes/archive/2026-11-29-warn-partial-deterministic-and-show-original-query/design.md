## Context

See proposal.md for why. Current behavior, all at `main` = `949a3fb4`:

- `reasoning`, `interpretedQuery` and `interpretedQueryVerified` are computed in one place,
  `applyReasoningFields` (`src/tools/intent-reasoning-summary.ts:288-330`). It first removes any AI-written
  value of those keys (`stripAiServiceFields(result)` at `:296`, defined at `:112-118`), builds the summary
  (`buildReasoningSummary` call at `:304`, result stored at `:305`), and writes `interpretedQuery` and
  `interpretedQueryVerified` only when the AI path resolved and its rewrite is safe display text
  (`:308-313`). Any failure there strips the three keys again and is logged, never thrown (`:323-328`).
- `reasoning.deterministic` is `SUCCESS` only when the deterministic result is resolved and operation is
  `MATCHED`, service type `MATCHED`, location `GROUNDED` (`:180-181`). `buildReasoningSummary` returns no
  summary when there is no deterministic snapshot (`:161`) or the operation is a read, a destructive one,
  or a specification-authoring one (`:165`). The snapshot records whether the deterministic result was
  resolved (`DeterministicSnapshot.resolved`, `:54-55`).
- The handler calls `applyReasoningFields` at `src/tools/intent-resolution.ts:3820`, after it has set
  `requestBody.humanExpression = intent` (`:3795`) and before the dispatch decision. `intent` is passed as
  the received query. No code after that call adds a warning.
- `DETERMINISTIC_PATH_FAILED` is pushed in one place, the "only AI succeeded" branch of the merge
  (`:1789-1812`, reason at `:1805`), whose condition is `aiResult.resolved && !regexResult.resolved`
  (`:1790`). It therefore never appears when the deterministic path resolved. Its message is built from the
  deterministic error reason. The header comment lists it as a non-gating single-path warning
  (`:216`).
- For a location phrase with no alias, the deterministic path does not fail: it keeps the phrase as the
  location id and sets `locationStatus = 'unverified'` (`:3439-3449`; the code comment says unknown
  locations flow through to II MS). That is the `sydni` case: a resolved deterministic result with
  `location: NOT_GROUNDED`. Today the only warnings are the gating ones, for example
  `LOCATION_NOT_GROUNDED` (`applyLocationGroundingWarning`, `:1977`, pushed at `:1996`).
- Dispatch is withheld by any warning whose reason is in `DISPATCH_GATING_WARNING_REASONS` (`:952`).
  `dispatchWithheldSentence` (`:932`) is appended only to messages of reasons in that set.
- `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` carries `interpretedQuery` (`:273`), `interpretedQueryVerified` and
  `reasoning` (`:275`) as optional properties; `warnings[].reason` is a plain string in
  `RESOLUTION_ERROR_SCHEMA` (`:222`), not an enum.
- `dispatchIntent` builds its `resolveResult` input from that schema with `.partial().passthrough()`
  (`src/tools/dispatch-intent.ts:44-70`), so a result with a new optional property is accepted.
- `pushWarning` is private to `intent-resolution.ts` (`:644`); `intent-reasoning-summary.ts` imports only
  types from that module (`:20-21`) to avoid an import cycle.
- `intent` is an unbounded string at the schema (`src/interfaces/routes/index.ts:167`) but the HTTP layer
  rejects a body over the per-route ceiling with a 413 (`src/interfaces/mcp.ts:109-121` defines the error, `:583-596` maps it to the 413, `:767-800`
  reads the body).

## Goals / Non-Goals

**Goals:**
- A caller reads, from `warnings[]` alone, that the deterministic path only partly resolved the query, and
  which of operation, service type and location fell short.
- A caller reads the query as received and the AI's reading side by side at the top level of the result.
- `interpretedQueryVerified`, `reasoning`, the fixed-text `guidance`, the dispatch gate and every existing
  warning behave exactly as before.

**Non-Goals:**
- Tri-state verification of the rewrite and structured-output verification of the AI's rewrite (a later
  phase of #222).
- Any change to what gates dispatch, to the confirmation token, or to `guidance`.
- A dedicated audit column, or any migration, for `originalQuery` or the new warning. The audit row already
  copies `result.warnings` whole into its `warnings` JSON column (`src/tools/intent-resolution.ts:3775`,
  `src/db/audit-repository.ts:75`) and is built after `applyReasoningFields` (`:4025`), so a stored row
  carries `DETERMINISTIC_PATH_PARTIAL`, with its three statuses in the message, like any other warning.
  `originalQuery` is not stored.
- Any change under `prompts/` or to the AI's output format: nothing in this change is taken from the AI.
- Removing, renaming or rewording an existing warning reason or field.
- Changing how the AI's warnings with any reason other than `DETERMINISTIC_PATH_PARTIAL` are handled.
  Dropping AI-written warnings for the other service-computed reasons is a follow-up (see Risks).

## Decisions

**D1. A new reason, `DETERMINISTIC_PATH_PARTIAL`, rather than reusing `DETERMINISTIC_PATH_FAILED`.**
`DETERMINISTIC_PATH_FAILED` means the deterministic path produced no resolution, and its message quotes the
deterministic error. Emitting it for a resolved-but-unverified result would change what an existing,
documented reason means (docs/nlp-natural-language-guide.md reads it as "the answer came from the AI
alone") and would be an edit to an existing reason, not an addition. A second reason keeps "nothing" and
"only part" distinguishable and keeps the change additive. The two are mutually exclusive, so a caller
never sees both.

**D2. Derive the warning from the `reasoning` summary and the snapshot, inside `applyReasoningFields`,
not from a new branch in the merge.** The summary already holds the definition the issue wants named
(`deterministic: FAILED` for the query as received), computed once and identical whichever path produced
the result, including when the post-resolution location check replaces the result (the handler refreshes
the snapshot for that case, `:3782-3787`). A new warning in the merge would need the same condition
re-derived in each of the merge's returns and would miss the replaced-result case. The trade-off is that
the warning is appended after the merge's own warnings, which is acceptable because the spec requires only
that existing warnings keep their relative order. The condition is: result resolved, `snapshot.resolved`,
`reasoning.deterministic === 'FAILED'`, and no `DETERMINISTIC_PATH_FAILED` already present. The function
returns the warning (pure), and `applyReasoningFields` appends it, so no runtime import from
`intent-resolution.ts` is added.

**D3. Fire for any partial deterministic result, not only the location-only case.** The user chose this.
The alternative, firing only when operation and service type match and the location is ungrounded, matches
the literal `sydni` example and is the smaller change, but it leaves `crat lb in melb` with a diverged
operation and still no warning naming the deterministic path. The accepted consequence is that
`crat lb in melb` gains a fifth warning.

**D4. Non-gating, and its message does not use `dispatchWithheldSentence`.** The partial states already
coincide with a gating warning in the cases that matter (`LOCATION_NOT_GROUNDED` for a missing alias,
`OPERATION_DIVERGENCE` for a diverged operation), and the gate reads `reason`, never `message`
(comment above `:932`, set at `:952`). Adding the new reason to the gating set would risk withholding a write that is
dispatchable today, which is a behavior change. A message saying "Dispatch is withheld" on a warning that
does not withhold it would be false whenever it is the only extra warning, so the message states only what
the deterministic path did. Explicit comment next to `DISPATCH_GATING_WARNING_REASONS` records the
omission.

**D5. The message is a static template over the three status enums.** It reads, for example,
`Deterministic resolution only partly succeeded (operation: MATCHED, service type: MATCHED, location:
NOT_GROUNDED); it did not confirm this result on its own.` The statuses are enum values computed by the
service, so no character of the query or of the AI's output can reach it. This keeps the property PR #220
established for `guidance`: nothing a query or the AI says reaches a field a calling agent is likely to
read as the service's own instruction.

**D6. `originalQuery` is a sibling string field, set where `interpretedQuery` is set.** It is written in
the same block as `interpretedQuery` (`:308-313`), so the two always appear together, and it is added to
the keys `stripAiServiceFields` removes, so an AI-written value cannot survive on any path (the AI's raw
JSON is the result object on AI-resolved paths, `intent-reasoning-summary.ts:10-14`). It is
set from the `receivedQuery` argument, the same `intent` string the handler already echoes into
`requestBody.humanExpression` (`:3795`). Alternatives:
- Make `interpretedQuery` an object `{ original, interpreted }`: breaking, and it would change the shape
  that `interpretedQueryVerified` and the docs refer to. Rejected.
- Echo the original into `guidance` or into the new warning's message: reverses PR #220's deliberate
  fixed-text decision, made because an automated review showed query text next to an instruction to
  dispatch with `override:true` is an injection channel. Rejected.
- Treat requirement (2) as already met by `requestBody.humanExpression`: leaves the caller digging in the
  request body, and the issue asks for it beside the reading. Rejected by the user.

**D7. `originalQuery` is returned verbatim, not filtered by the safe-display-text rule.** It is the
caller's own text and equals `requestBody.humanExpression`, which the response already carries verbatim
(`:3795`), so it adds no content the caller cannot already read in the same response. Filtering it would
make it disappear for exactly the queries a caller most wants to see beside the reading (ones with quotes
or punctuation), while giving no protection, because the unfiltered copy is in the same response. PR #220
named that echo channel out of scope; this change keeps it the same size class and does not widen it.

**D8. `DETERMINISTIC_PATH_PARTIAL` is owned by the service: an AI-written warning with that reason is
dropped.** Found by the pass-1 security audit (A1). `validateAIResolvedResult` keeps any well-formed AI
warning whatever its reason (`src/tools/intent-resolution.ts:484-492`, `:570-574` at `949a3fb4`; the
implementation commits shifted later lines), so without this an AI,
or a query that manipulates it, could add an entry with the new reason and instruction-like text, which a
caller and the docs read as a service status note, and which the audit row would store. The new reason has
no legitimate AI producer, so dropping every AI-written entry that carries it removes nothing that exists
today. It is done where the service-owned keys are already removed, `stripAiServiceFields`, which runs on
the AI's JSON inside `validateAIResolvedResult` and again on the final result at the top of
`applyReasoningFields`, so every path is covered, and the service's own entry (appended later in
`applyReasoningFields`) is never touched. The array is edited in place and the `warnings` key is deleted
when nothing is left, matching `sanitizeResolutionErrors`, which returns nothing for an empty list. The log
line for a dropped entry carries a count and the reason, never the entry: the existing log for malformed
entries prints the dropped entries, and this one must not. Alternatives:
- Accept the forgery as pre-existing pass-through: rejected. The reason is new and presented as
  service-authored, so this change would introduce a trust claim it cannot keep.
- Drop AI warnings for every service-computed reason (`DETERMINISTIC_PATH_FAILED`,
  `LOCATION_NOT_GROUNDED`, the divergence reasons): the right longer-term hardening, but it changes
  behavior that exists today and is wider than an additive change. Recorded as a follow-up.
- Make the builder skip when a `DETERMINISTIC_PATH_PARTIAL` entry is already present: leaves the AI's text
  in the response. Rejected.

## Risks / Trade-offs

- **[Existing tests assert exact warning lists]** Handler-level tests compare `warnings` with `toEqual`
  (for example `intent-resolution-ai-warning-sanitization.test.ts`, `intent-resolution-divergence-gate.test.ts`,
  `intent-resolution-prompt-contract.test.ts`), and integration files read warning reasons. A new warning
  changes those lists wherever the deterministic result is resolved but partial. → Mitigation: the first
  implementation task runs those files, updates each expectation with the new entry, and records which
  changed; merge-level tests (`intent-resolution-merge.test.ts`) are unaffected because the warning is
  added after the merge. Every update is reviewed as a contract change, not a snapshot refresh.
- **[`originalQuery` echoes the caller's text verbatim, and `intent` has no schema-level length bound]** A
  long query is now returned twice (`humanExpression` and `originalQuery`). → Mitigation: it is bounded by
  the HTTP layer's per-route body ceiling (`mcp.ts:109-121`, `:583-596`), the field appears only when a rewrite exists,
  and it is the same trust class as the existing `humanExpression` echo. Flagged for the reviewer; no new
  bound is added in this change.
- **[AI-written warnings can impersonate a service-computed reason]** The AI's parsed JSON is the result
  object, and `validateAIResolvedResult` keeps any well-formed AI `warnings[]` entry whatever its reason.
  For `DETERMINISTIC_PATH_PARTIAL` this is closed by D8. It stays open for every other reason, exactly as
  before this change: the AI could forge `DETERMINISTIC_PATH_FAILED` or `LOCATION_NOT_GROUNDED`. One
  consequence touches this change: the builder skips whenever any warning with reason
  `DETERMINISTIC_PATH_FAILED` is on the result and cannot tell a service-built entry from an AI-written
  one, so an AI-forged `DETERMINISTIC_PATH_FAILED` would stop the service from adding the real
  `DETERMINISTIC_PATH_PARTIAL` (a missing informational warning, never a changed dispatch decision).
  → Mitigation: the forged `DETERMINISTIC_PATH_PARTIAL` is dropped (D8) and tested with the audit's
  payload; the rest is pre-existing, unchanged here, and recorded as a follow-up: drop AI-authored warnings
  whose reason is computed by the service, in `validateAIResolvedResult`, as its own change because it
  alters behavior that exists today.
- **[A caller treats `DETERMINISTIC_PATH_PARTIAL` as gating]** It is not, and arrives together with a gating
  warning in the common cases. → Mitigation: the message does not mention dispatch; the docs say it is
  informational and name the reasons that do withhold dispatch.
- **[The warning appears when the AI is unavailable]** With `semanticAi: SKIPPED`, a deterministic-only
  result with an unverified location now also carries it. → Mitigation: this is intended (the deterministic
  path is the only path and only partly resolved); a spec scenario pins it.
- **[AI nondeterminism]** Whether a rewrite exists, and so whether `originalQuery` appears, varies run to
  run. → Mitigation: unit tests drive it with an injected AI outcome; integration assertions are on
  service-computed fields and on the presence of `originalQuery` only when `interpretedQuery` is present.
- **[Docs examples go stale]** Captured responses in the guide list warnings. → Mitigation: documentation
  tasks re-capture from a real run, or state plainly that no capture was possible; sample JSON is not
  hand-edited.

## Migration Plan

None needed: both changes are additive and optional. Existing callers ignore the new field and the new
reason; `dispatchIntent` accepts a result that carries them. Rollback is a revert of the source change;
nothing is stored, so there is no data to undo.
