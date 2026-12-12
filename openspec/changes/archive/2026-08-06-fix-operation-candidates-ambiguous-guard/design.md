## Context

See proposal.md - Why. The relevant code is a single guarded block in
`src/tools/intent-resolution.ts` (~line 3518):

```js
if (!gatedResult.refinementNeeded && !gatedResult.ambiguous && gatedResult.operation?.candidates?.length) {
  gatedResult.dispatch = { ready: false };
  gatedResult.ambiguous = true;
  gatedResult.operationCandidates = gatedResult.operation.candidates.map(...);
  gatedResult.guidance = `Ambiguous operation — please clarify: ...`;
  logger.info('Dispatch blocked: ambiguous operation', ...);
}
```

The `!gatedResult.ambiguous` condition serves one legitimate purpose (per its
own comment, referencing a PRD #68 incident): don't let this block's generic
`guidance` string clobber a more specific domain-ambiguity guidance message
already set by the earlier merge logic (~lines 1418-1508). It has an
unintended second effect: it also prevents `dispatch`, `operationCandidates`,
and the log line from ever executing in that case.

## Goals / Non-Goals

**Goals:**
- Always attach `operationCandidates` when `gatedResult.operation?.candidates?.length`
  is truthy, regardless of whether `ambiguous` was already `true`.
- Preserve the existing protection against overwriting an already-set,
  more-specific `guidance` message.

**Non-Goals:**
- Not changing when/why `ambiguous` itself gets set (domain-ambiguity logic
  is untouched).
- Not changing `dispatch.ready` gating semantics — both ambiguity sources
  already correctly block dispatch via `DISPATCH_GATING_WARNING_REASONS`;
  redundantly re-setting `dispatch = { ready: false }` when already blocked
  is harmless but not the focus of this fix.
- Not touching `intent-divergence-corroboration` or any other capability in
  this file.

## Decisions

**Decision: split the compound guard into two independent conditions rather
than restructuring the merge logic.**

The block currently gates four effects (`dispatch`, `ambiguous`,
`operationCandidates`, `guidance`) behind one `!gatedResult.ambiguous` check.
The fix narrows the guard to only the one effect that needed it:

```js
if (!gatedResult.refinementNeeded && gatedResult.operation?.candidates?.length) {
  if (!gatedResult.dispatch || gatedResult.dispatch.ready !== false) {
    gatedResult.dispatch = { ready: false };
  }
  gatedResult.ambiguous = true;
  gatedResult.operationCandidates = gatedResult.operation.candidates.map(...);
  if (!gatedResult.guidance) {
    gatedResult.guidance = `Ambiguous operation — please clarify: ...`;
  }
  logger.info('Dispatch blocked: ambiguous operation', ...);
}
```

`guidance` is only overwritten when it isn't already set — which is exactly
the PRD #68 protection, expressed directly instead of as a side effect of
gating the whole block. `ambiguous` is idempotently re-set to `true` (already
true in the domain-ambiguity-first case, harmless).

**Alternative considered**: keep the compound guard but add a second block
specifically for the "already ambiguous but candidates missing" case. Rejected
— it duplicates the candidate-mapping logic and creates two places that can
drift out of sync; narrowing the single guard is simpler and keeps one source
of truth for how `operationCandidates` gets built.

**Alternative considered**: move `operationCandidates` population into the
domain-ambiguity merge block itself (~1418-1508), so it's set at the same
place `ambiguous` is. Rejected — that block doesn't have `gatedResult.operation`
fully resolved yet at that point in the flow (operation classification runs
after domain merge, per the existing comment "Operation classification is now
integrated into entity resolution" at ~3495), so the candidates aren't
available there without reordering unrelated logic.

## Risks / Trade-offs

- **[Risk]** Narrowing the guard changes `dispatch`/`ambiguous`/`guidance`
  write behavior in the domain-ambiguity-already-true case, which wasn't
  exercised by the specific `!gatedResult.ambiguous` short-circuit before.
  → **Mitigation**: `dispatch` is now only written when not already
  `{ready: false}` (idempotent, no observable change from the caller's
  perspective since both paths already resulted in a blocked dispatch);
  `guidance` is only written when unset, preserving the PRD #68 protection
  exactly. Covered by the new spec scenarios and the existing (currently
  intermittently-failing) integration test assertions, which should now pass
  deterministically.
- **[Risk]** Some other code path may rely on `operationCandidates` being
  absent when `ambiguous` was set by domain-ambiguity alone (no operation
  candidates case). → **Mitigation**: the fix is still gated on
  `gatedResult.operation?.candidates?.length` — when there are no operation
  candidates, nothing changes for that path.

## Migration Plan

No data migration or deployment sequencing needed — this is a pure logic fix
within a single request-handling function, no schema or persisted-state
changes. Rollback is a plain revert if needed.
