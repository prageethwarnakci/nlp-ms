## Why

GitHub issue #471 (p3, severity low), found by the cross-agent review of #408 / PR #467 (CR-003, Medium). Line numbers are at `main`
`5cb41db5`, `src/tools/intent-resolution.ts` (IR) unless another file is named.

#467 (change `hold-ai-destructive-on-domain-ambiguity`, merged, not yet archived) holds an AI-chosen **destructive** operation on a
domain-ambiguity result without override. The owner decided only that case (2026-12-07). The review found that an AI-chosen
**conditional** operation (catalogue class `conditional`: `submitExistingDraft`, `replaceIntent`, `replaceDraft`, `authorSpecDraft`;
`catalogue/intent-operations.openapi.yaml`) with an id the user never typed stays overridable on the same verbless two-service query:

- The deterministic path flags the ambiguity (IR:4667-4680, `{resolved:false, ambiguous:true, operation: unknown}`), the AI answers
  `replaceIntent <invented id>`, the merge keeps the AI's result and adds `DOMAIN_AMBIGUITY_DIVERGENCE` (IR:2770-2823), which offers
  override (`gatingWarningOffersOverride`, IR:1519-1528).
- `aiOnlyHoldIsDue` (IR:3229-3235) holds only the `destructive` class beside the divergence, so no `AI_ONLY_UNCORROBORATED` is added.
  The signed verdict's `noOverride` is `[]`, and `override: true` plus confirmation sends an AI-chosen PUT or PATCH to an id the AI made up.

Owner decision on #471 (2026-12-08): **option 2**. Hold such a result without override only when the AI invented the target id; when
the user typed the id, it stays overridable as today. Creates and reads stay overridable, destructive operations stay held.

A second, smaller problem is in the same hold's text. The `AI_ONLY_UNCORROBORATED` message on a domain ambiguity reads "the
deterministic path failed (DOMAIN_AMBIGUITY) and nothing corroborates the result ... Re-send the request with an explicit operation
and, for an existing resource, its id." It names no service, says nothing of the target the AI chose, and tells the caller to re-send
without saying what was unclear. The owner approved a wording that says what is unclear, names the candidates and gives the one step.

A third, tiny one: the #467 delta spec scenario "The check is idempotent" has two WHEN cases and one THEN (review CR-006).

## What Changes

- **A conditional AI-chosen operation whose target id the request does not carry gets `AI_ONLY_UNCORROBORATED`** beside
  `DOMAIN_AMBIGUITY_DIVERGENCE`. `aiOnlyHoldIsDue` gains one branch: the catalogue class is `conditional` and the result carries a
  target id (any of `id`, `draftId`, `intentId`, `specId`) that is not one of the ids the deterministic reading of the request typed.
  "Typed" is decided from deterministic data only (design D2): the target ids of the deterministic classification
  (`regexResult.operation.target`) plus the ids the classifier's own id rules read from the request text
  (`extractTypedTargetIds`, new in `operation-classifier.ts`), compared as exact, whole, case-sensitive strings. No AI-written field
  decides it.
- **No override lifts it**, at resolve time and at dispatch time: the existing hold refuses override (`gatingWarningOffersOverride`),
  `dispatchHoldsOf` signs it into the verdict's `noOverride`, and `dispatchIntent` returns `HOLD_NOT_OVERRIDABLE`.
- **Typed id, no id, creates, reads: unchanged.** A conditional operation whose every carried id the user typed stays overridable. A
  conditional operation that carries no id is held structurally already (`TARGET_ID_REQUIRED`, never overridable). Destructive
  operations stay held as #467 made them; a create and a read stay overridable.
- **The refusal text says what is unclear and the one step** (design D6). On a domain-ambiguity hold the `AI_ONLY_UNCORROBORATED`
  message names the competing services (`formatContestedServices`: at most five, then "and N more"), names the target when the AI
  chose it (bounded and redacted by `boundAiText`, never raw), and closes with the existing re-send sentence extended to name what to
  send ("Name the service, the operation and the intent you mean and send it again."). The ordinary AI-only message is unchanged.
- **Spec fix (CR-006):** split the THEN of "The check is idempotent" in the #467 delta, one outcome per case.
- **Docs and changelog:** `docs/analysis/intent-resolution-pipeline.md`, `docs/nlp-natural-language-guide.md`, the main-spec deltas
  and a `bugfix` fragment (design D7).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ai-fuzzy-match-confidence-gate`: the requirement "A write resolved by the AI path alone stays dispatch-gated" (as #467 modifies it)
  no longer leaves every conditional operation on a domain ambiguity overridable, and states the message of the domain-ambiguity hold.
- `dispatch-confirmation-gate`: the requirement "An AI-chosen destructive operation on a domain-ambiguity result is held without
  override" (added by #467) is modified in its sentence about conditional operations and its idempotence scenario (CR-006); a new
  requirement states the conditional case.

## Impact

- Code: `src/tools/intent-resolution.ts` (`aiOnlyHoldIsDue`, `applyAiOnlyProvenanceWarning`, a message builder, `withheldClosingSentence`
  takes an optional instruction, `mergeAIandRegexResults` passes the request text on) and `src/tools/operation-classifier.ts` (one new
  exported pure function over the existing id rules).
- Tests: a new unit file `tests/unit/tools/intent-resolution-ai-conditional-invented-id-hold.test.ts`, updates to the unit tests that pin
  the old message or the "conditional stays overridable" rule (listed in `tasks.md`). Integration tests belong to a tester; the ones that
  pin the old wording are listed in `tasks.md`.
- Contract: no MCP tool schema (`RESOLVE_INTENT_TOOL_*_SCHEMA`), REST path or response shape changes; the reason is an existing one.
  A result that was dispatchable by override is refused with the existing `HOLD_NOT_OVERRIDABLE`, and one warning message changes text.
- Rollback: revert the commit; no data, token or verdict format changes (design, Migration Plan).
