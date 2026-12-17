## Why

GitHub issue #408 (p3, severity low), found by the security audit (SA-002, Info) of the #378/#388/#391 change
(`close-contradicted-reading-gaps`). Line numbers are at `main` `a88f6f09`: `src/tools/intent-resolution.ts` (IR) unless another
file is named. The maintainer decided on 2026-12-07 (comment on #408): refuse override for an AI-chosen destructive operation on
a domain-ambiguity result; a create or a read on the same kind of result stays overridable.

What happens today, found by reading the code and pinned by the unit tests of this change:

- A verbless query that names two services ("surgical slice with load balancing in Sydney") classifies as `unknown` and reaches
  the deterministic domain-ambiguity return (IR:4636-4649, `{resolved:false, ambiguous:true, operation}`, no `errors`).
- When the AI path resolves the same query confidently, say with `deleteIntent <id>` (an id the user never typed), the merge keeps
  the AI's result and adds `DOMAIN_AMBIGUITY_DIVERGENCE` (IR:2752-2816). That reason offers override
  (`gatingWarningOffersOverride`, IR:1519-1528).
- `applyAiOnlyProvenanceWarning` (IR:3239-3261) returns as soon as any dispatch-gating warning is present (IR:3248), so
  `AI_ONLY_UNCORROBORATED` is not added, although `aiOnlyResultIsCorroborated` (IR:3194-3212) says no: the classifier found no
  operation, so nothing but the AI says "delete" and nothing but the AI says which id.
- No operation hold exists for it: `OPERATION_DIVERGENCE` is added only for a concrete deterministic operation that differs
  (IR:3104, IR:5121), and `unknown` is no value (`compareOperation`, `intent-reasoning-summary.ts:539-541`, the #378 decision).
- So `override: true` plus confirmation sends the AI-chosen DELETE. The signed dispatch verdict carries only the overridable
  `DOMAIN_AMBIGUITY_DIVERGENCE` hold (`dispatchHoldsOf`, IR:5268), so `dispatchIntent` accepts it too.

This is the opposite of the rule Engram #2751 (`architecture/ai-only-write-provenance-gate`) records: a write the AI alone chose is
never dispatch-ready, decided by deterministic provenance and never by a field the AI wrote. The ordinary AI-only result obeys it;
the domain-ambiguity result, which is also AI-chosen, slipped past because its own overridable warning satisfied the "already
gated" test.

## What Changes

- **A destructive AI-chosen operation on a domain-ambiguity result gets `AI_ONLY_UNCORROBORATED`.** In
  `applyAiOnlyProvenanceWarning`, a result whose only dispatch-gating warnings offer override, and include
  `DOMAIN_AMBIGUITY_DIVERGENCE`, no longer counts as "already gated" when the operation's catalogue class is `destructive` and the
  deterministic classification does not corroborate it (`aiOnlyResultIsCorroborated`, unchanged). The existing hold is added, with
  its existing text, its existing re-send instruction and its existing log line. No new warning reason, no new hold code.
- **No override lifts it, at resolve time and at dispatch time.** `AI_ONLY_UNCORROBORATED` already refuses override
  (`gatingWarningOffersOverride`), so `dispatchHoldsOf` signs it into the verdict's `noOverride` list, and `dispatchIntent` returns
  `HOLD_NOT_OVERRIDABLE` for `override: true`. `DOMAIN_AMBIGUITY_DIVERGENCE` stays on the result, still overridable on its own,
  as a hold beside a non-overridable one already is (`REQUEST_BODY_INCONSISTENT` beside it today).
- **A create and a read on the same result keep today's behaviour.** The class is the operation catalogue's class of the named
  operation (every destructive one: `deleteIntent`, `retireSpecification`, `deleteDraft`), never the `operationClass` label the AI
  wrote.
- **Not changed.** The both-resolved merge's `OPERATION_DIVERGENCE` against `unknown` stays overridable (issue #408 names it as
  policy, not a regression; out of scope). The domain-ambiguity result where the deterministic path resolved and the AI flagged the
  ambiguity (the operation is the deterministic one) is not an AI-chosen operation and is unchanged.
- **Docs and changelog.** The main specs, `docs/analysis/intent-resolution-pipeline.md` and the natural-language guide say what the
  hold does; a `bugfix` changelog fragment records that a caller that overrode such a result now gets a refusal.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: the requirement "A write resolved by the AI path alone stays dispatch-gated" no longer exempts a
  destructive operation on a domain-ambiguity result from `AI_ONLY_UNCORROBORATED`; the scenario "One path flagged ambiguity and
  the AI resolved confidently" is split by the operation's class.
- `dispatch-confirmation-gate`: a new requirement states that an AI-chosen destructive operation on a domain-ambiguity result is held
  without override, in the verdict and in `dispatchIntent`.

## Impact

- Code: `src/tools/intent-resolution.ts` only (`applyAiOnlyProvenanceWarning` and the one sentence of its doc comment; a reason
  name for the deterministic failure when the deterministic result carries `ambiguous` and no `errors`).
- Tests: a new unit file, `tests/unit/tools/intent-resolution-ai-destructive-domain-ambiguity-hold.test.ts`, and the existing unit
  tests that pinned the old overridable behaviour for a destructive operation (listed in `tasks.md`). Integration tests belong to a
  tester (listed in `tasks.md`).
- Contract: `warnings[].reason` values and the verdict's holds are plain strings, so no MCP tool schema
  (`RESOLVE_INTENT_TOOL_*_SCHEMA`) and no REST path or response shape changes. A result that was dispatchable by override is now
  refused with the existing `HOLD_NOT_OVERRIDABLE`: a hold that tightens within the existing security model, the same kind as
  `close-contradicted-reading-gaps` (#378, #388) and `hold-spec-identity-outside-catalogue` (#407), which shipped as `bugfix`
  fragments. `breaking` stays for a change of contract shape that needs caller action (`sign-dispatch-verdict-and-single-use-tokens`).
  `design.md` D5 records the human design gate.
- Rollback: revert the one function; no data, token or verdict format changes (see the design's Migration Plan).
