## Context

See `proposal.md` for why. This is Phase 1 of issue #237; the Phase 2 items it lists are not designed here.

Current state, from `main` at `891bba61` (after #245):

- `handleDispatchIntentTool` (`src/tools/dispatch-intent.ts:586-614`) is the single public exit. It
  calls `handleDispatchIntentToolInner` (`:226`, not exported) and then `auditDispatch({...})`
  (`:595-609`) with ten fields. One row is written per call, whatever the outcome.
- The override is read at `:255` and checked at `:267-295`. The block only rejects (confidence `0`
  or missing at `:272-282`, non-empty `operation.candidates` at `:284-294`). An accepted override is
  simply the call falling through it. The readiness check is `:298`
  (`!ready && !dryRun && !override`).
- The supplied-versus-catalogue class mismatch is only logged (`:358-370`), through
  `suppliedClassForLog` (`:191-194`), which returns a recognised class, `invalid` or `absent`.
- The audit insert (`src/db/audit-repository.ts:81-100`) names ten columns. Reads use `SELECT *`
  (`src/db/audit-query-service.ts`), and `src/interfaces/schemas/audit.ts` types a row as
  `z.record`, so a new column reaches `GET /api/v1/nlp/audit/dispatches` with no schema edit.
  Migrations run in filename order from `migrations/` (`src/db/migrate.ts`), each in its own
  transaction, recorded in `_migrations`; there is no hard-coded list.
- `dispatchWithheldSentence` (`src/tools/intent-resolution.ts:1030-1032`) has twelve call sites over
  eight gating reasons; they are `:837`, `:838`, `:1001`, `:1126`, `:1303`, `:1333`, `:1354`, `:1381`,
  `:1776`, `:2081`, `:2128` and `:2220`. The gate itself reads `reason`, never `message`
  (`DISPATCH_GATING_WARNING_REASONS`, `:1078`).

### Threat model

The caller is a holder of the nlp-ms Bearer token, or anyone, when `NLP_MS_AUTH_TOKEN` is unset.
Override is not a privilege escalation: that caller can already obtain a signed `DELETE` from
`resolveIntent` with plain text. What override defeats is the safety layer: a mistaken or
prompt-injected AI client clears a hold with one flag, and the warning text invites it.

This change gives **detection and a less misleading prompt, not prevention**. The new audit fields
record what the caller posted, not what `resolveIntent` decided; nothing links a posted result to a
real one, which is what Phase 2's signed result or server-side record would add. One consequence is
usable already: a posted `requestId` that matches no `resolutions` row shows up as an override row
with no joinable resolution.

## Goals / Non-Goals

**Goals:**
- Every dispatch row says whether an override was accepted, what readiness was posted, and which
  target and path it named; the class mismatch that is only logged today is stored.
- One warn line per accepted override that survives an audit outage.
- Two gating warnings stop inviting an override where the archived designs call it the exposure.
- The gaps Phase 2 will close are pinned by tests that say so.

**Non-Goals:**
- Changing which overrides `dispatchIntent` accepts or what it sends. The text change is not a
  control.
- A query filter or a REST parameter for overridden dispatches (an additive contract change).
- Signing, expiry, single use, per-reason refusal or an elevated identity (Phase 2).
- The guidance text in `src/tools/intent-reasoning-summary.ts` and the `override` description in
  the MCP input schema (see Risks).

## Decisions

### D1. "Accepted" means the override passed the rejection block, and it is not "took effect"

`override_accepted` is `true` when `override === true` and the call falls out of the block at
`:268-295`. The flag is set there, before the readiness check, so it holds for every later outcome
(`needs_confirmation`, `INVALID_TOKEN`, `dispatched`, `dry_run`).

It does **not** mean the override changed the outcome. A caller may send `override:true` with a
result that was already ready. Rather than guess at intent, the row keeps the facts apart:
`override_accepted` plus `posted_dispatch_ready`, and the log adds `bypassedReadinessGate`
(`override && postedReady !== true && !dryRun`, the exact condition under which `:298` would have
refused). A query for "overrides that mattered" is `override_accepted AND posted_dispatch_ready IS
NOT TRUE`.

An override handshake is two calls (bootstrap, then confirm), so it leaves two rows and two warn
lines. That is accurate (two requests were made) and is documented rather than collapsed.

*Alternatives.* Record the flag only when `bypassedReadinessGate` holds: simpler for the headline
case, but loses the ready-plus-override rows, which are themselves worth seeing, and bakes one
reading of "accepted" into the data. Record the flag as the raw posted input and let rejected
overrides read `true`: the rejection is already in `error_detail`, but a count of `override_accepted`
would then include refusals.

### D2. Five nullable columns, forward-only, no default

`migrations/003_add_dispatch_override_audit.sql` adds, with `ALTER TABLE dispatches ADD COLUMN`:

| Column | Type | Value |
|---|---|---|
| `override_accepted` | `BOOLEAN` | D1; `NULL` for rows written before `003` |
| `posted_dispatch_ready` | `BOOLEAN` | the posted `dispatch.ready` as a boolean, `NULL` if absent |
| `target_id` | `TEXT` | the id the posted target names, via `targetIdOf` (`id`, `draftId`, `intentId`, `specId`) |
| `request_path` | `TEXT` | the path of the request built or sent (`result.request?.path`), `NULL` if none or if it is not a string |
| `operation_class_mismatch` | `JSONB` | `{"supplied", "catalogue"}` of the posted result, `NULL` when they agree or the operation is uncatalogued; derived in the wrapper, so every row carries it |

- **No default on `override_accepted`.** `DEFAULT FALSE` would make every earlier row read as "no
  override", which is false precisely for the rows nobody can check. `NULL` keeps "not recorded"
  distinct. The writer always sets `true` or `false`.
- **`request_path` is the request, not the posted target.** For a confirmed write the request is
  built from the signed body (`:453-463`, then re-checked at `:494-499`), so the path is what ran,
  not what the caller wrote around the token. `target_id` is the posted target, named as such. For
  a rejection that built no request the path is `NULL`. One case is caller-asserted, not
  service-chosen: a `needs_confirmation` preview for a result posted with `dispatch.ready: true`
  is built from the posted confirmation body (`:381-383`, `:402-414`), which nothing has verified
  at that point, so the row holds what the caller posted. The column is written only when that
  path is a string (a posted object would otherwise be stored as its JSON text), and the audit
  type comment and the docs say which rows are caller-asserted.
- **NUL is replaced in the two new text columns.** Postgres rejects a NUL in a `TEXT` parameter
  (`invalid byte sequence for encoding "UTF8": 0x00`), and the audit write is fail-open, so a caller
  who puts a NUL in the target id (which also lands in the path built from it) would silently drop
  their own override row, and three of those in a row open the circuit breaker the resolution rows
  share. `insertDispatch` therefore replaces each NUL with U+FFFD in `target_id` and `request_path`
  (the replacement keeps it visible that something odd was posted, where stripping would hide it).
  The warn line does not depend on the database, and `JSON.stringify` escapes a NUL there. The same
  hazard already exists for `resolution_request_id` and the fallback `operation` column (see Risks);
  it is not fixed here, so as not to change two existing columns in a change about new ones.
- **`operation_class_mismatch` is `JSONB` with the safe vocabulary.** `supplied` comes from
  `suppliedClassForLog`, so the raw caller label never reaches a row any more than it reaches a log
  (the comment at `:361-363` states that rule). Two text columns would work; one object keeps "no
  mismatch" a single `NULL`. It describes the **posted result**, like `posted_dispatch_ready` and
  `target_id`, so it is derived from the input in the wrapper and every row carries it. The existing
  log line (`:364`) stays where it is and fires only when a call reaches that check; a row for a call
  refused earlier (`DISPATCH_NOT_READY`, `OVERRIDE_NOT_ALLOWED`) still shows a forged label, which is
  worth seeing, and a `NULL` there would otherwise read as "the classes agree".
- **`002` is not edited, there is no index and there is no new query filter.** A filter would add an
  optional REST parameter, which is a contract change Phase 1 excludes, and nothing here queries by
  the flag, so an index would be unused. The existing query returns the columns because it reads
  `SELECT *`.
- **Nothing secret is stored.** No request body, confirmation body, token or `Authorization` value.
  The existing test that checks a refused call's row against a posted canary
  (`dispatch-intent-signed-body.test.ts:740-745`) is narrowed, not kept as it was: the row now
  carries the posted target in `target_id` on purpose (a refused call still records what was
  posted), so it asserts that field and that the rest of the row, the error text and the token stay
  free of the canary.

### D3. One fact travels in an internal out-parameter; the others are derived from the input

The wrapper at `:586` builds a small mutable `DispatchAuditTrail` and passes it to
`handleDispatchIntentToolInner` as a fifth argument. The inner function writes `overrideAccepted`
at the end of the block at `:268-295`: it is the only fact that only the inner function knows.
`posted_dispatch_ready`, `target_id` and `operation_class_mismatch` are pure functions of the posted
input, so the wrapper derives them itself, through small helpers that the inner function's log line
calls too where it carries the same value (the row and the log cannot disagree). That way every row
carries them, a call rejected before the override block included (a call with no `resolveResult`
reads `NULL`). The helpers are total over any JSON-shaped input: they only type-check and use
optional chaining, because the wrapper runs them after a real request may already have been sent. `posted_dispatch_ready` is read the way the gate at
`:298` reads `dispatch.ready`, by truthiness, and is `NULL` only when the posted result carries no
`dispatch.ready` at all. `request_path` comes from `result.request?.path`.

*Why not the alternatives.*
- Adding the fields to `DispatchIntentResult` would change the public output type and the MCP and
  REST shapes, which Phase 1 holds fixed, and the result is returned to the caller.
- Having the inner function return `{ result, trail }` touches every return site of a function that
  has many; the out-parameter changes none of them.
- Deriving "accepted" in the wrapper (`input.override && no OVERRIDE_NOT_ALLOWED`) is wrong:
  `INVALID_INPUT` and `NO_OPERATION` also return before the block is reached.
- Logging from the wrapper cannot see "accepted" either, and the log must come from the point of
  acceptance to carry `bypassedReadinessGate`.

`targetIdOf` (`src/tools/operation-dispatcher.ts:68`) is exported so the id the path is filled from
and the id the row records cannot disagree about which key names the target. It is not changed.

### D4. One warn line, written where the override is accepted

After `:295`, once, when `override` is true:

`logger.warn('Dispatch override accepted', { requestId, resolutionRequestId, operation, targetId, postedReady, bypassedReadinessGate, dryRun })`

- It follows the two models in the file: `:213` (a fixed vocabulary, `requestId`) and `:364` (names,
  classes, never a body, token or raw label). Values are an id, names and booleans.
- It is a `warn`, not an `info`: an accepted override is the event the issue says must stand out
  from "a normal confirmed one", and a `warn` is what the rejection lines already use.
- It is written **before** the audit write and independently of it. The audit write is fail-open
  and circuit-broken (`audit-repository.ts:139-148`), so during a database outage the row is lost;
  the log is then the only record, which is the reason to have both.
- `resolutionRequestId` (a string, else `null`) and `targetId` (a string, else `null`) are
  caller-posted, logged as posted, as `:501-506` already logs the path (which embeds the target id).
  `operation` is caller-posted too, and unlike the class-mismatch line it is not known to be a
  catalogue key here, so it is logged as a string of at most 128 characters and as `invalid` when it
  is not a string. The two existing lines that log it raw (`:299`, `:390`) are left as they are.
  `JSON.stringify` in the console logger escapes newlines and NUL, so a posted value cannot split or
  forge a line.

### D5. Which holds stop advertising `override:true`

The wording only is changed; `dispatchIntent` still accepts an override for these results, which is
a Phase 2 decision (refusing it per reason). Override does nothing to the data: it skips `!ready`
and signs a token for whatever operation, target and body the caller posts (`:298`, `:381-401`),
and the only service-side checks are confidence and candidates (`:267-295`). So the sentence is
right where the hold concerns a value a human can read in the preview and confirm, and wrong where
the hold is "the service cannot tell this is what the user asked for".

| Reason (call site) | Advertise? | Why, from the code |
|---|---|---|
| `AI_ONLY_UNCORROBORATED` (`:2220`) | **Stop** | `aiOnlyResultIsCorroborated` (`:2164-2182`) denies exactly the cases override makes dangerous: a read and a destructive operation named against each other, a class label the catalogue does not confirm, an AI-carried target id the deterministic path never extracted. The archived design records the exposure (`ai-only-hold-requires-matching-operation/design.md`, Open Question 2, and D5 at `:155-163`). The noun "result" gives a human nothing concrete to confirm. |
| `OPERATION_DIVERGENCE` (`:2081`), deterministic operation concrete and different | **Stop** | Two classifiers disagree about the action; AI's operation and target are returned as authoritative (Open Question 3 of the same design). |
| `OPERATION_DIVERGENCE`, deterministic operation absent or `unknown` | Keep | The PRD #57 flow: the deterministic classifier cannot classify "prov LB ..." and AI infers `createIntent`. `tests/integration/tools/intent-resolution-4.test.ts:73-149` runs it end to end with an override. Removing the hint removes a documented, legitimate path. |
| `LOCATION_NOT_GROUNDED` (`:2128`), `LOCATION_DIVERGENCE` (`:837`, `:838`), `PREFERENCE_DIVERGENCE` (`:1303`-`:1381`), `TARGETS_DIVERGENCE` (`:1001`), `CONSTRAINTS_DIVERGENCE` (`:1126`) | Keep | The value is named in the message or visible in the preview, and the human confirms a field. `LOCATION_NOT_GROUNDED` is the canonical flow (`docs/nlp-natural-language-guide.md:125-128`). |
| `DOMAIN_AMBIGUITY_DIVERGENCE` (`:1776`) | Keep, **owner decision for Phase 2** | `ambiguous:true` already withholds the result (`RESULT_NOT_SETTLED`), and its own guidance says "specify which one you need", which sits oddly beside an override hint. But PRD #68 designed override as the human validation path for it and `domain-ambiguity-override-gate.test.ts` pins that. Changing a deliberate product decision is not a Phase 1 text edit. |

The "concrete" test for `OPERATION_DIVERGENCE` is `regexOperation` (`:2000`, the deterministic
operation, `''` when the path returned none) being neither `''` nor `'unknown'`
(`operation-classifier.ts:356` is where `unknown` comes from). It is in scope at the call site, so
the branch needs no new plumbing.

**The new sentence** is ` Dispatch is withheld. Re-send the request with an explicit operation and,
for an existing resource, its id.`, from a second helper next to `dispatchWithheldSentence`, with no
parameter. It keeps "Dispatch is withheld", which the existing requirement and four tests demand of
every gating warning, and it is true of a create (no id) and of a delete (an id). It deliberately
does not say "override is not available", because it is.

**Edit footprint in `src/tools/intent-resolution.ts`** (issue #239 edits this file in parallel to
bound AI-written text): the helper block (`:1021-1032`, a second function added beside it) and the
two call sites (`:2081`, `:2220`). Neither call site interpolates AI-written text (`:2220` uses the
deterministic path's `errors[0].reason`). The other ten call sites stay byte-identical, and the
`DISPATCH_GATING_WARNING_REASONS` literal stays exactly as it is, because four tests parse it with a
regular expression (`intent-resolution-divergence-gate.test.ts:437-441` and the others).

### D6. The unpinned gaps get characterization tests that say so

New unit tests, in a `describe` titled `KNOWN GAP, issue #237 Phase 2`, assert what happens today so
that a Phase 2 change has to edit them on purpose:

- a posted `dispatch.ready: true` with a token minted over the posted body, and no `override`,
  dispatches;
- the same token replayed, with a different `sessionId` and without `override`, dispatches again
  each time (the token is a bare HMAC of the body: no expiry, nonce, session, `requestId` or
  caller);
- the second call after an `AI_ONLY_UNCORROBORATED` override sends the ETag `GET` and then the
  `DELETE` with the service's own credentials. The existing test
  (`intent-resolution-ai-only-hold-operation-match.test.ts:165-184`) stops at `needs_confirmation`.

Each says in its name and comment that it documents a gap and is not a behaviour to keep. They are
not in a spec: a spec must not require the bug.

### D7. Tests, in the repository's two layers

- **Integration** extends `tests/integration/workflows/audit-trail-e2e.test.ts` (already enrolled in
  the `audit-trail-e2e` job, which has Postgres). It posts a hand-built `deleteIntent` result with a
  unique `requestId`, `dispatch.ready: false` and `override: true`, no token, to
  `/api/v1/nlp/dispatches`. The call returns `needs_confirmation` and sends nothing downstream, so
  no AI provider and no IC-MS are needed. It reads the row back with
  `GET /api/v1/nlp/audit/dispatches?resolutionRequestId=` and `toMatchObject`. This adds no file, so
  `run-integration-tests.sh` and `ci.yml`, which issue #241 edits, are not touched. The integration
  assertions on the two changed warning texts (`intent-resolution-gating-warning-messages.test.ts`,
  `helpers/gating-warning-text.ts`) are updated in the same task.
- **Unit** is the new `tests/unit/tools/dispatch-intent-override-audit.test.ts` on the harness
  `dispatch-intent-class-trust.test.ts` uses (mocked `auditDispatch`, a stubbed `fetch`, a mock
  logger, and the `NEVER_LOGGED` / canary helpers), plus the DB-level updates: the exact column list
  and versions `[1, 2, 3]` in `migrations-schema.test.ts`, the three `DispatchAuditData` factories,
  and a testcontainers round trip that writes a row with the new fields and one in the old shape.

### D8. Spec deltas: one new capability and two modified requirements

`dispatch-override-audit` is new because the audit layer has no capability spec. The wording
requirements live in `intent-divergence-corroboration` and `ai-fuzzy-match-confidence-gate`, so those
are modified, each with the full requirement text because a modified requirement replaces the old
one at archive. `intent-divergence-corroboration` needs two: the requirement that says dispatch is
withheld, and "Reconciliation warning messages call the non-AI path deterministic", because its
"Operation divergence" scenario carries the literal message and would otherwise contradict the first.
`dispatch-confirmation-gate` is **not** modified: the unarchived change
`dispatch-strip-bearer-from-returned-request` (#238) modifies "Dry-run, override and readiness
behaviour are unchanged" and "A real write executes the request its confirmation token signed", and a
second modification of the same requirements would collide at archive. This change adds no override,
readiness or token behaviour for that capability to state.

## Risks / Trade-offs

- **[The text change is not a control]** `dispatchIntent` still accepts an override for the two holds
  whose text changed, and a client that was already going to send `override:true` still can →
  Mitigation: say so in the proposal, here and in the changelog; the audit row and log are what make
  it visible; Phase 2 owns refusal.
- **[A column the running code expects may not exist yet]** The migrate Job is a Helm
  `post-install,post-upgrade` hook (`charts/templates/audit-retention-cronjob.yaml:55-80`, hook weight
  5), so during an upgrade a new pod can run `insertDispatch` before `003` has applied. The insert then
  fails, `auditDispatch` swallows it (fail-open) and the row is lost, **for every dispatch in that
  window, not only overrides**; sustained failures (three in a row) open the audit circuit breaker for
  30 seconds at a time, and **that breaker is shared with the resolution rows**
  (`audit-repository.ts:35-39`), so resolution rows are dropped while it is open too. Nothing waits on
  it: the failure is a fast query error, the write is fail-open and the dispatch is never failed or
  held → Mitigation: the warn line in D4 does not depend on the database, so every accepted override is
  still recorded; the window is the gap between pod start and the Job finishing; and the audit is
  fail-open by design. Whether to move the hook to `pre-upgrade` is an Open Question.
- **[Caller-controlled strings are stored and logged]** `target_id` and `request_path` hold what the
  caller posted or what was built from it, with no truncation. The values are written through
  parameterised queries (`$n` placeholders, as for the existing columns), logged as JSON fields, and
  bounded only by the request size limit of the transport → Mitigation: no new exposure beyond
  `operation`, which the row already stores as posted; a NUL is replaced (D2) so it cannot make the
  write fail; if a length bound is wanted it is a follow-up, not a reason to leave the override
  unrecorded.
- **[Found while auditing, not changed here]** (a) A NUL in `resolution_request_id` or in the fallback
  `operation` column fails the audit insert today, so a caller can drop a row and, with three calls,
  keep the shared breaker open (the new `target_id` and `request_path` no longer add to this).
  (b) `fillPath` (`operation-dispatcher.ts:73-75`) puts the target id into the path without encoding it.
  (c) The audit routes are guarded only by the single `NLP_MS_AUTH_TOKEN` bearer and are open when it is
  unset; the new columns hold the posted target id, a relative path and a fixed-vocabulary class pair,
  which the same caller could already approximate from `operation` and `downstream_response`.
  (d) A non-string posted `operation` reaches the `TEXT` `operation` column through `auditedOperation`
  and is serialised by node-postgres (`{a:1}` is stored as `{"a":1}`, an array as a Postgres array
  literal); it cannot fail the insert. (a), (b) and (d) are worth their own change; (c) is the
  documented threat model.
- **[Accepted after the second audit pass]** (N1) The 128 character cut of the logged `operation` counts
  UTF-16 code units, so an astral character at the boundary can be split; `JSON.stringify` writes the
  lone surrogate as an escape, so the log line stays valid JSON, and the spec says "characters" as
  JavaScript counts them. (N2) `target_id` and `request_path` have no length cap and keep control
  characters as posted (the same as the existing `operation` column): a 10 MB id was stored in full in
  a probe, bounded only by the request body cap, and a terminal escape sequence is stored as posted, so
  an operator reading rows raw in a terminal could see it. NUL is the only character PostgreSQL rejects
  in `TEXT` and it is replaced (D2). Nothing here discloses more than the caller posted → Mitigation:
  none in Phase 1; a cap or an escape for control characters is a follow-up for all caller-derived text
  columns together.
- **[The row records what was posted, not what was decided]** An override row can be forged in the
  sense that the posted `ready` or target is whatever the caller sent → Mitigation: it is evidence of
  the request, which is what an audit row is; the join to `resolutions` on `resolution_request_id` shows
  a result `resolveIntent` never produced; Phase 2 closes the gap.
- **[Two rows per override]** A count of rows overstates the number of overrides by about two →
  Mitigation: documented; the confirmed-call row has `outcome: dispatched`.
- **[Characterization tests freeze today's gaps]** → Mitigation: named and commented as known gaps, so
  a Phase 2 change updates them knowingly.
- **[The guidance text still advertises override]** `VERIFIED_GUIDANCE`
  (`intent-reasoning-summary.ts:410-411`) says "dispatch with override:true", and it is reachable for
  an `AI_ONLY_UNCORROBORATED` or concrete `OPERATION_DIVERGENCE` hold when a verified rewrite exists
  (the call at `intent-resolution.ts:4257-4260` passes any gating warning). That file and call are in
  the parallel #239 PR's area → Mitigation: not touched here, listed as a known limitation, and
  narrowed by reason in a follow-up once #239 lands.
- **[The MCP `override` description says "Ignored"]** `dispatch-intent.ts:94-99` says an override is
  "Ignored for unresolvable or ambiguous operations" where the code rejects it with
  `OVERRIDE_NOT_ALLOWED`. It is MCP schema text, which Phase 1 holds unchanged → listed, not fixed.
- **[Spec archive order]** Another change may modify the same requirement in
  `intent-divergence-corroboration` (issue #239 bounds AI-written text and may restate the
  "Reconciliation warning messages" requirement) → Mitigation: whichever change archives second
  re-copies the requirement from the then-current main spec; `openspec validate --strict` is run before
  the PR.
- **[Merge conflicts in docs]** `docs/analysis/intent-resolution-pipeline.md` and
  `docs/nlp-natural-language-guide.md` conflicted in every sibling PR → Mitigation: merge `origin/main`
  into the branch when it moves; never rebase or force-push.

## Migration Plan

1. Merge. The Helm hook Job applies `003` on install and upgrade (`src/db/migrate-cli.ts`);
   `src/jobs/audit-retention-worker.ts:56` runs the same runner as defence in depth. The migration is
   `ALTER TABLE ... ADD COLUMN` of nullable columns with no default, which does not rewrite the table.
2. Existing rows keep `NULL` in every new column. `override_accepted IS NULL` means "written before
   `003`".
3. **Rollback.** Rolling the application back is safe: the old insert names ten columns and leaves
   the new ones `NULL`. The runner is forward-only, so the columns stay; removing them is a manual
   `ALTER TABLE dispatches DROP COLUMN ...` and is not part of a rollback. The warning-text change
   reverts with the code.
4. No configuration, no Helm value and no client change is required.

## Open Questions

- Should the migrate hook run before the new pods start (`pre-upgrade`), so a column added by a
  migration never trails the code that uses it? It decides how long the window in Risks lasts, not
  what the specs say, and it affects every future migration, so it belongs to its own change.
- Whether `DOMAIN_AMBIGUITY_DIVERGENCE` should keep advertising an override is an owner decision for
  Phase 2, together with refusing an override per withhold reason.
- Whether `GET /api/v1/nlp/audit/dispatches` should gain an `overrideAccepted` filter. It is an
  additive REST parameter and so a contract decision; until then a database query on the column
  serves.
