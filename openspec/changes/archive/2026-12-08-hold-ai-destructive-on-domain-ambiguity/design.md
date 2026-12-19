## Context

GitHub issue #408. Maintainer decision (2026-12-07): an AI-chosen destructive operation on a domain-ambiguity result, where nothing
deterministic corroborates the operation, is held without override. A create or a read on the same result keeps today's overridable
`DOMAIN_AMBIGUITY_DIVERGENCE`. Line numbers are at `main` `a88f6f09`, in `src/tools/intent-resolution.ts` (IR) unless named.

How the pieces fit today:

- `mergeResults` (the inner merge, IR:2742-2816). When exactly one path flags `ambiguous` and the other resolved, the confident
  side is kept, `ambiguous` is set, and one `DOMAIN_AMBIGUITY_DIVERGENCE` is pushed. Two directions:
  - the deterministic path ambiguous, the AI resolved: the result is the AI's, **including its operation** (IR:2761, 2769). The
    deterministic path's own `operation` is only used when the AI wrote none (IR:2802);
  - the AI ambiguous, the deterministic path resolved: the result is the deterministic one, its operation is the deterministic
    one, so it is not AI-chosen.
- `gatingWarningOffersOverride` (IR:1519-1528) decides by reason. `DOMAIN_AMBIGUITY_DIVERGENCE` offers override;
  `AI_ONLY_UNCORROBORATED`, `VERIFICATION_CONTRADICTED`, `REQUEST_BODY_INCONSISTENT`, `SPEC_NOT_IN_CATALOGUE` and an unmarked
  `OPERATION_DIVERGENCE` do not. The one rule drives the closing sentence of each warning (`withheldClosingSentence`, IR:1535) and
  the override flag of each hold the verdict signs (`resultHoldsOf`, IR:5305-5319, `dispatchHoldsOf`, IR:5268).
- `applyAiOnlyProvenanceWarning` (IR:3239-3261), run once after the merge by `mergeAIandRegexResults` (IR:3263-3277): for a resolved
  AI result the deterministic path did not resolve, it adds `AI_ONLY_UNCORROBORATED` unless `aiOnlyResultIsCorroborated`
  (IR:3194-3212: the same catalogued read or destructive operation on both sides, labels equal to the catalogue's class, no id the
  classifier did not extract) holds, **or any dispatch-gating warning is already present** (IR:3248). The second exemption exists so
  an ordinary AI-only result is held by `LOCATION_NOT_GROUNDED` and a second application adds nothing.
- The deterministic domain-ambiguity return (IR:4636-4649) has `resolved: false`, `ambiguous: true`, the classifier's `operation`
  and no `errors`. A verbless query (`surgical slice with load balancing in Sydney`) classifies as `unknown`; the destructive early
  return (IR:4541) does not apply to it.

So for the deterministic-ambiguous direction, `regexResult.resolved` is false and the AI's `deleteIntent <id>` is not corroborated
(the classifier's `unknown` is not in the catalogue), but the exemption at IR:3248 is satisfied by `DOMAIN_AMBIGUITY_DIVERGENCE`
itself. Nothing else holds the operation: `operationContradictedForDispatch` does not count `unknown` as a value (#378, D1 of
`close-contradicted-reading-gaps`), and the structural holds (`TARGET_ID_REQUIRED` and the others) are satisfied by an id.

Related decisions: Engram #2751 (`architecture/ai-only-write-provenance-gate`, change `harden-ai-only-dispatch-gate`): a write that
only the AI path chose is never dispatch-ready, decided by deterministic provenance (the merge branch and the classifier), never by a
field the AI wrote. `ai-only-hold-requires-matching-operation` narrowed the exemption to a matching catalogued operation.
`hold-on-contradicted-verification`, `close-contradicted-reading-gaps` and `hold-spec-identity-outside-catalogue` added non-overridable
holds and left `DOMAIN_AMBIGUITY_DIVERGENCE` alone beside them.

## Goals / Non-Goals

**Goals**

- An AI-chosen destructive operation on a domain-ambiguity result that the classifier does not corroborate is held, and no
  `override: true` lifts the hold: not in the text of the result, not in the signed verdict, not in `dispatchIntent`.
- The destructive class is the catalogue's class of the named operation (`deleteIntent`, `retireSpecification`, `deleteDraft`
  today, and any operation the catalogue marks `x-safety-class: destructive` later), never the `operationClass` label the AI wrote.
- A create and a read on the same result keep their overridable holds (`DOMAIN_AMBIGUITY_DIVERGENCE`, and `LOCATION_NOT_GROUNDED` on a
  create whose location is not grounded) and get no `AI_ONLY_UNCORROBORATED`.
- The change is consistent with Engram #2751: provenance decides, and no AI field is read.

**Non-Goals**

- The both-resolved merge's `OPERATION_DIVERGENCE` against a deterministic `unknown` (IR:3104): it stays overridable. Issue #408
  calls it policy, the maintainer's decision names only the domain-ambiguity result.
- A read on a domain-ambiguity result. The maintainer decided reads stay overridable.
- A conditional operation (`replaceIntent`, `submitExistingDraft`, `replaceDraft`, `authorSpecDraft`) the AI chose on a domain-ambiguity
  result. The maintainer's decision names destructive operations only, so a conditional one, with an id the user never typed, stays
  overridable on the same verbless query. This is out of scope here, no behaviour changes, and it is tracked as a decision-needed
  follow-up, issue #471 ("Decision needed: an AI-chosen conditional operation on a domain-ambiguity result is still dispatchable by override").
- The deterministic-resolved, AI-ambiguous direction: the operation is deterministic, not AI-chosen.
- A new warning reason, a new hold code, a new field, a changed schema or prompt, a changed token or verdict format.
- Rewording `DOMAIN_AMBIGUITY_DIVERGENCE`'s message (see D3).
- The ordinary AI-only result (`regexResult` failed without ambiguity): already held by `AI_ONLY_UNCORROBORATED` when uncorroborated.

## Decisions

### D1. Shape: let the destructive domain-ambiguity result carry `AI_ONLY_UNCORROBORATED`, not a new operation hold

Issue #408 offers two shapes. Chosen: change the "already gated" test of `applyAiOnlyProvenanceWarning` (IR:3248) so that
`DOMAIN_AMBIGUITY_DIVERGENCE` does not exempt a destructive operation. Precisely, the hold is **due** (and the function goes on to
the corroboration test and adds the warning) when:

1. the result carries no dispatch-gating warning (as today); **or**
2. the catalogue class of the result's operation is `destructive`, and every dispatch-gating warning the result carries offers
   override (`gatingWarningOffersOverride`), and one of them is `DOMAIN_AMBIGUITY_DIVERGENCE`.

Otherwise the function returns, as today. The merge-branch condition (`resolved`, an AI result, the deterministic path not resolved)
and the corroboration test (`aiOnlyResultIsCorroborated`) are unchanged and keep their place before this check.

Why this one:

- **Smallest.** One predicate in one function (about ten lines with the helper), no new reason, so none of the reason lists
  (`DISPATCH_GATING_WARNING_REASONS`, `SERVICE_OWNED_WARNING_REASONS`, `POST_MERGE_WARNING_REASONS`, the `safe-error-text` length
  bound, the output-schema description, the reasoning summary's lists, `docs`) changes.
- **Safest.** It reuses a hold whose whole path is already tested: the warning's text and re-send instruction
  (`resendInstructionOf`), `gatingWarningOffersOverride` (false), `dispatchHoldsOf` (it signs `AI_ONLY_UNCORROBORATED` into
  `noOverride`), `dispatchIntent`'s `HOLD_NOT_OVERRIDABLE` refusal and its audit row. There is no second place that has to learn the
  rule, so the text and the check cannot disagree (the property `gatingWarningOffersOverride` exists for).
- **It is the rule of Engram #2751, applied where it was skipped.** The provenance gate says an AI-only write is held whatever the AI
  put in its fields; the destructive domain-ambiguity result is an AI-only write by the same test (the merge branch, the classifier's
  operation), and it was skipped only because a weaker warning was already present. The decision reads the catalogue's class and the
  classifier's operation, never an AI field.
- **It uses the same corroboration rule.** A destructive operation the classifier does corroborate (the same catalogued operation, no
  id the classifier did not extract) is unchanged, as the maintainer asked.

Alternative: **an operation hold** (a new gating reason, say `DESTRUCTIVE_OPERATION_UNCORROBORATED`, produced in the merge's
domain-ambiguity branch or in `applyVerificationContradictions`, refused in `gatingWarningOffersOverride`, with its own text, its own
`resendInstructionOf` row, an entry in each reason set, the length bound in `safe-error-text`, the schema description and the
specs). Rejected: it duplicates what `AI_ONLY_UNCORROBORATED` already says ("this write was resolved by the AI path alone ... nothing
corroborates the result"), adds an externally visible reason (the contract widens for every caller that switches on reasons), and
needs the corroboration predicate called from a second place, which is how two copies of a rule drift. It would also be the shape a
read could be added to by editing one condition, for no reason the maintainer gave.

Alternative: **stop `DOMAIN_AMBIGUITY_DIVERGENCE` suppressing `AI_ONLY_UNCORROBORATED` for every operation**. Rejected: it would hold a
create and a read too, which the maintainer decided stay overridable, and it would change the established "exactly one gating
warning" scenario for the ordinary overridable case.

Alternative: **refuse the override in `dispatchIntent` only**, by reading the operation class of the posted result. Rejected:
`dispatchIntent` reads the signed holds, never the posted warnings or operation (the point of `sign-dispatch-verdict-and-single-use-tokens`
D3), and the result a caller reads would still say an override is possible.

### D2. "Destructive" is the catalogue's class; only an overridable-only gate is replaced

The class is `catalogueClassName(result.operation)` (IR:3174), the safety class of the catalogue entry for the named operation. An
operation the catalogue does not contain is `absent`, not destructive; such a result is already refused (`OPERATION_NOT_CATALOGUED`,
no override). An `operationClass: 'create'` label on a `deleteIntent` does not hide it, and a `destructive` label on a
`createIntent` does not add the hold: the AI's label never decides (`own-ai-claimed-fields-in-resolve-intent` D3).

Condition 2 of D1 requires every existing gating warning to offer override. If a hold that refuses override is already there
(`OPERATION_DIVERGENCE` against a concrete operation, `VERIFICATION_CONTRADICTED`, ...), the result is already not overridable and no
second warning is added, which keeps the function idempotent and the warnings list as short as today. If an overridable gating
warning other than the domain ambiguity is there as well (not reachable today for a destructive operation, which has no location
warning, but the predicate does not depend on that), the hold is still added: the rule is about the whole result.

Order matters for one shape: the merge runs before the handler adds the contradicted-operation hold (`applyVerificationContradictions`,
issue #378). A destructive AI operation on a domain ambiguity against a concrete, different deterministic operation (the classifier read
a create, the AI answered a delete) therefore carries `AI_ONLY_UNCORROBORATED` from the merge and then the handler's `OPERATION_DIVERGENCE`:
two holds that refuse override, the shape an AI-only delete against a concrete operation already carries. The result was already
refused; it names one more reason. The one existing test that pinned `noOverride: ['OPERATION_DIVERGENCE']` for it is updated.

Idempotence: once added, `AI_ONLY_UNCORROBORATED` is itself a gating warning that refuses override, so a second application sees a
non-overridable gate and adds nothing (condition 2 fails; condition 1 fails).

### D3. The domain-ambiguity warning keeps its text; the new hold is named in the deterministic reason

`DOMAIN_AMBIGUITY_DIVERGENCE`'s closing sentence still reads "Confirm the service, then use override:true to dispatch if the operation
allows an override." The qualifier is true: for this result the operation does not allow it, and the `AI_ONLY_UNCORROBORATED` warning
beside it and `dispatchIntent`'s refusal say what to do. This is the established shape for a result with an overridable and a
non-overridable hold (`REQUEST_BODY_INCONSISTENT` and `VERIFICATION_CONTRADICTED` already sit beside the divergence), and the text of
`DOMAIN_AMBIGUITY_DIVERGENCE` is pinned for every caller by `intent-divergence-corroboration`. Rewording it only for destructive
operations would make the same reason carry two texts, which a reader and a test would have to tell apart; the rule that "the text and
the check cannot disagree" is per warning, and each warning here is truthful on its own.

The `AI_ONLY_UNCORROBORATED` message names the deterministic path's failure reason (`regexResult.errors[0].reason`, else
`unknown reason`). The deterministic domain-ambiguity result has no `errors`, so the message would say "failed (unknown reason)",
which is false for an ambiguity. For a result that is `ambiguous` with no error the reason is the fixed literal `DOMAIN_AMBIGUITY`
(a literal the service writes; no AI or caller text). Nothing else in the message, the log line or the verdict changes.

### D4. Reach: which directions and shapes are held

| Merge result | Operation source | Corroborated by the classifier | Before | After |
|---|---|---|---|---|
| deterministic ambiguous, AI resolved a destructive op | AI | no (`unknown`, a different op, or an id the classifier did not extract) | `DOMAIN_AMBIGUITY_DIVERGENCE`, overridable | + `AI_ONLY_UNCORROBORATED`, no override |
| same, the classifier names the same op and extracted the same ids | AI, equal to the classifier's | yes | overridable | unchanged |
| deterministic ambiguous, AI resolved a create or a read | AI | n/a | overridable | unchanged |
| AI ambiguous, deterministic resolved | deterministic | n/a | overridable | unchanged (the deterministic path resolved, so the function returns) |
| both ambiguous, or the other path failed | none | n/a | hard block (`resolved: false`) | unchanged |

### D5. Contract, human design gate and changelog type

The change is a hold that tightens within the existing security model: no MCP tool schema (`RESOLVE_INTENT_TOOL_*_SCHEMA`), REST path
or response shape, token or verdict format changes; `warnings[].reason` and the verdict's holds are plain strings and
`AI_ONLY_UNCORROBORATED` is an existing reason. The behaviour change for a caller is that `override: true` on this result is refused
with the existing `HOLD_NOT_OVERRIDABLE` and a re-send instruction. Precedent: `close-contradicted-reading-gaps` (#378) did the same
for a contradicted operation and shipped as a `bugfix` fragment; `breaking` is used for a contract-shape change that needs caller
action (`sign-dispatch-verdict-and-single-use-tokens`). So the fragment is `bugfix`.

The human design gate (AGENTS.md "Human design gate": an issue that leaves the question to a human) applies to the *question* of
whether to hold, which the maintainer settled on #408 on 2026-12-07 ("refuse override"). The choice of shape and the rest are within the
decision. The gate does not stop the merge; the reviewer is told the decision source.

## Risks / Trade-offs

- **[A legitimate destructive request on a verbless two-service query is now refused]** -> The classifier found no verb, so the
  service cannot tell the user asked to delete; the re-send instruction asks for an explicit operation and an id, and the
  explicit request resolves through the deterministic path (a destructive early return), which is not on this branch. The maintainer
  accepted this trade-off.
- **[The domain-ambiguity text still offers override]** -> D3: the qualifier is true, a non-overridable hold is named beside it, and
  `dispatchIntent` names `AI_ONLY_UNCORROBORATED` and its instruction. Pinned by a test that both warnings are present and that the
  verdict's `noOverride` is exactly `['AI_ONLY_UNCORROBORATED']`.
- **[A destructive operation added to the catalogue later is held without a code change]** -> intended: the class is read from the
  catalogue, as everywhere else.
- **[Corroboration is wider than a user expects on an ambiguity]** -> `aiOnlyResultIsCorroborated` is unchanged; a destructive op the
  classifier names equally (the bare `deleteIntent` verb, no id, fell through the early return to the ambiguity) is corroborated only
  while it carries no id the classifier did not extract, and a result without an id is held structurally (`TARGET_ID_REQUIRED`).
- **[The deterministic reason literal `DOMAIN_AMBIGUITY` appears in a message]** -> a fixed literal in the service's own source, like
  `unknown reason`; the message-bound tests (`bounded-ai-text`) and the secret-scan tests see no AI text.

Failure modes considered: **drift** between the text and the check (none: the check is the existing `gatingWarningOffersOverride`);
**double application** (idempotent, D2); **AI field forgery** (the class is the catalogue's, an AI-written `AI_ONLY_UNCORROBORATED`
warning is dropped at ingress as before, `SERVICE_OWNED_WARNING_REASONS`); **a verdict signed before the warning** (the warning is
added in `mergeAIandRegexResults`, before `attachDispatchVerdict`, so the signed holds include it); **backward compatibility** of
clients that read `warnings[]`: they see one more warning of an existing reason on a result that was overridable.

## Migration Plan

No migration: no data, storage, schema, token or verdict format changes. A verdict signed before the deploy for a result of this
shape carries the overridable hold only and is accepted by the old and the new `dispatchIntent` alike until it expires
(15 minutes); a result resolved after the deploy carries the hold. Rollback: revert the commit. A result resolved while the change
was live and dispatched after the revert is refused by the old code only if it carries a non-overridable hold in its signed verdict,
which it does, so a rollback does not reopen a result that was already issued.
