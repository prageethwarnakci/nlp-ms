## Why

`dispatchIntent` with `override:true` is accepted for any posted result except one whose
operation confidence is 0 (or missing) or whose `operation.candidates` is non-empty
(`src/tools/dispatch-intent.ts:267-295`; the readiness check is skipped at `:298`). Every
hold built into the resolve path is advisory to `dispatchIntent`, which reads none of them.
Issue #237 confirmed by execution that a posted, unsigned result with `override:true` and
`dispatch.ready:false` yields a signed token on the first call and a real `DELETE` with the
service's own credentials on the second.

This change is **Phase 1** of #237: no contract change, no new control. It makes an accepted
override visible and stops the service from inviting one where the archived designs already
call it dangerous. Phase 2 (a control) needs owner decisions and stays open.

- **An accepted override leaves no trace.** Only a rejection is logged (`:273`, `:285`).
  The audit row (`handleDispatchIntentTool`, `:586-614`) has ten columns and none of them says
  whether `override` was set, what `dispatch.ready` the caller posted, which target or path
  the request named, or that the supplied `operationClass` disagreed with the catalogue (that
  disagreement is only logged, `:358-370`). An overridden `DELETE` therefore looks like an
  ordinary confirmed one.
- **The warning text invites it.** `dispatchWithheldSentence`
  (`src/tools/intent-resolution.ts:1030-1032`) closes all eight gating warnings with "then use
  override:true to dispatch if the operation allows an override". For `AI_ONLY_UNCORROBORATED`
  and for an `OPERATION_DIVERGENCE` against a concrete deterministic operation, the archived
  designs say override is the exposure, not the remedy
  (`openspec/changes/archive/2026-11-30-ai-only-hold-requires-matching-operation/design.md`,
  Open Questions 2 and 3).

## What Changes

- **Audit row (additive migration).** `migrations/003_add_dispatch_override_audit.sql` adds
  five nullable columns to `dispatches`: `override_accepted`, `posted_dispatch_ready`,
  `target_id`, `request_path` and `operation_class_mismatch`. `handleDispatchIntentTool`
  fills them for every call, through an internal out-parameter that
  `handleDispatchIntentToolInner` writes at the point it learns each fact. A row written
  before the migration reads `NULL` in `override_accepted`, never `false`.
- **One warn-level log line per accepted override**, at the point the override passes the
  confidence and candidates checks, carrying names, ids and booleans only.
- **Warning text.** `AI_ONLY_UNCORROBORATED` and `OPERATION_DIVERGENCE` (when the deterministic
  path classified a concrete operation that differs from the AI's) end with a re-send sentence
  and no longer mention `override:true`. Every other gating warning keeps the sentence.
  `OPERATION_DIVERGENCE` against an `unknown` deterministic operation keeps it too: that is the
  PRD #57 flow, pinned by `tests/integration/tools/intent-resolution-4.test.ts:73-149`.
- **Characterization tests, labelled as documenting a known gap (Phase 2 of #237):** a forged
  `dispatch.ready:true` with a minted token dispatches; the same token replayed (another
  `sessionId`, no `override`) dispatches again; and the second-call `DELETE` after an
  `AI_ONLY_UNCORROBORATED` override, which the existing unit test stops short of.
- **No behaviour change to dispatch.** Which overrides are accepted, what is sent, the token,
  `dryRun`, the readiness check, the MCP input and output schemas, the REST paths, and the
  `GET /api/v1/nlp/audit/dispatches` filters and response schema are all unchanged. The audit
  query reads `SELECT *` and its row schema is `z.record`, so the new columns appear in its
  output with no schema edit.
- **Out of scope (Phase 2, not designed here):** signing the resolve result or a server-side
  record keyed by `requestId`; refusing override for chosen withhold reasons; token expiry,
  nonce or single use; limiting override to an elevated identity.

## Capabilities

### New Capabilities
- `dispatch-override-audit`: what the dispatch audit row and the structured log record about an
  accepted override, the posted readiness, the target and path, and a class mismatch; what they
  never record; and that the fields are readable through the existing audit query.

### Modified Capabilities
- `intent-divergence-corroboration`: the requirement "Every dispatch-gating reconciliation
  warning states that dispatch is withheld" gains the re-send form for `OPERATION_DIVERGENCE`
  against a concrete deterministic operation; the requirement "Reconciliation warning messages
  call the non-AI path deterministic" is modified only in its "Operation divergence" scenario,
  which carries the literal message and is split in two. Its other scenarios are copied
  unchanged because a modified requirement is replaced as a whole.
- `ai-fuzzy-match-confidence-gate`: the requirement "A write resolved by the AI path alone stays
  dispatch-gated" no longer says the `AI_ONLY_UNCORROBORATED` message states that `override:true`
  is needed, and its message scenario changes accordingly. Its other scenarios are copied
  unchanged.

`dispatch-confirmation-gate` is deliberately not touched: the unarchived change
`dispatch-strip-bearer-from-returned-request` modifies the same requirements, and nothing here
changes what that capability says about override, readiness or tokens.

## Impact

- `migrations/003_add_dispatch_override_audit.sql` (new, forward-only; `002` is not edited;
  `src/db/migrate.ts` picks it up from the directory listing).
- `src/db/audit-types.ts:42-53` (`DispatchAuditData`), `src/db/audit-repository.ts:81-100`
  (`insertDispatch`).
- `src/tools/dispatch-intent.ts`: the out-parameter, one log call after `:295`, the five fields
  in the `auditDispatch({...})` literal at `:595-609`.
- `src/tools/operation-dispatcher.ts:68`: `targetIdOf` is exported (no behaviour change).
- `src/tools/intent-resolution.ts`: only the helper at `:1021-1032` and the two call sites,
  `OPERATION_DIVERGENCE` (`:2081`) and `AI_ONLY_UNCORROBORATED` (`:2220`). Issue #239 edits this
  file in parallel to bound AI-written text, so nothing else here changes;
  `DISPATCH_GATING_WARNING_REASONS` (`:1078`) stays byte-identical, and
  `src/tools/intent-reasoning-summary.ts` is not touched.
- Not touched: `src/clients/*`, `src/interfaces/*`, the operation catalogue, the confirmation
  token code, the Helm chart, `tests/integration/infrastructure/run-integration-tests.sh` and
  `.github/workflows/ci.yml` (the integration test extends an enrolled file, which keeps this
  change clear of #241's edits to those two).
- Tests: `tests/unit/db/migrations-schema.test.ts` (columns, versions `[1, 2, 3]`), the three
  `DispatchAuditData` factories, a testcontainers round trip, the exact-string warning tests
  (`intent-resolution-merge.test.ts`, `intent-resolution-ai-only-dispatch-gate.test.ts`,
  `intent-resolution-ai-only-hold-operation-match.test.ts`), the integration warning-text
  assertions and helper, `audit-trail-e2e.test.ts`; new
  `tests/unit/tools/dispatch-intent-override-audit.test.ts`.
- Docs: `prds/40-audit-trail.md`, `docs/analysis/intent-resolution-pipeline.md`,
  `docs/nlp-natural-language-guide.md`, `docs/nlp-dev-cluster-commands.md` (prose only);
  changelog fragment `changelog.d/audit-accepted-dispatch-overrides.bugfix.md`.
- Callers: a client that reads the two changed warning messages sees a different closing
  sentence for those two cases. No client in this repository parses it.
- Known limitations, recorded rather than fixed (see `design.md`): the guidance text in
  `intent-reasoning-summary.ts:410-411` still says "dispatch with override:true"; the `override`
  description at `dispatch-intent.ts:94-99` says "Ignored" although the code rejects (MCP schema
  text); `dispatchIntent` still accepts override for the two holds whose text changes.
