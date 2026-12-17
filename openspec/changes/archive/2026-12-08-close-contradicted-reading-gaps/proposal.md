## Why

GitHub issues #378, #388 and #391, the three follow-ups of #374. The maintainer decided each one on 2026-12-05, in a comment on
the issue; the decisions are quoted in design.md, "Context". Line numbers are at `main` `5e14b499`: `src/tools/intent-resolution.ts`
(IR) and `src/tools/intent-reasoning-summary.ts` (SUM), unless another file is named.

#347 (change `hold-on-contradicted-verification`) and #374 (change `compare-request-body-ids-in-verification`) hold dispatch when
the deterministic reading contradicts the returned specification or service type. Three gaps were left open on purpose, each
pending a decision:

- **#378: a contradicted operation is only advised.** When only the AI path resolved (AI-only), or the deterministic path flagged a
  domain ambiguity, the merge emits no `OPERATION_DIVERGENCE`. A concrete deterministic operation that differs from the AI's then
  adds only the non-gating `VERIFICATION_CONTRADICTED_ADVISORY` (IR:4927-4943). If the result's other holds are overridable
  (`LOCATION_NOT_GROUNDED`, `DOMAIN_AMBIGUITY_DIVERGENCE`), `override: true` dispatches the AI's operation against the one the
  classifier read. When both paths resolve, the same disagreement refuses override (IR:2970-2975, IR:1426-1430).
- **#388: nothing checks the AI's body against its own top level when the deterministic path has no value.** Every copy is then
  `unverified` (SUM:462-466). An override of `LOCATION_NOT_GROUNDED` or `DOMAIN_AMBIGUITY_DIVERGENCE` signs and sends the AI's
  `requestBody`, whose digest the verdict binds (`src/tools/dispatch-verdict.ts:75-93`). That body may name a different
  specification or service type from the top-level fields the human reads.
- **#391: `specKey` is signed and sent but never compared.** The allowlist keeps `requestBody.intentSpecification.specKey`
  (IR:1922). IC-MS's acceptance criteria rely on it (ADR-021: IC-AC-002 `INTENT_SPECIFICATION_KEY_MISMATCH`, IC-AC-005
  `INTENT_SPECIFICATION_KEY_REQUIRED`, and group authorisation bound to the specKey). Yet an AI body naming another catalogue
  entry's `specKey` reads `verified` and is dispatch-ready with a token.

## What Changes

- **#378: a contradicted operation refuses override.** When the deterministic path classified a concrete operation and the
  resolved AI reading returns a different one, the result gets an `OPERATION_DIVERGENCE` that refuses override. It is the same
  existing reason and the same rule as when both paths resolve.
  - It applies whatever the merge branch (AI-only or domain ambiguity) and whatever the operation's class, read and destructive
    included.
  - It adds no warning where the merge already pushed a non-overridable `OPERATION_DIVERGENCE`.
  - `VERIFICATION_CONTRADICTED_ADVISORY` no longer names the operation. It is kept for the location.
- **#391: `specKey` is compared, strictly.** `verification.specification` also compares the top-level `specification.specKey` and
  the body's `intentSpecification.specKey` with the deterministic body's `intentSpecification.specKey`.
  - A missing, empty, non-string or different copy is `contradicted` (#374 D2), so `VERIFICATION_CONTRADICTED` holds it, not
    overridable.
  - A deterministic result with no `specKey` does not compare it.
- **#388: a new hold, `REQUEST_BODY_INCONSISTENT`.** When the deterministic reading has no value for the specification or the
  service type, and the result's request body does not carry exactly the identity its top level returns, the result is held under
  the new gating reason `REQUEST_BODY_INCONSISTENT`:
  - it is signed into the dispatch verdict and refuses override;
  - it is service-owned, so an AI-written copy is dropped at ingress;
  - its message is fixed text that names the field (`specification`, `service type`) and never a value.

  The copies compared are `intentSpecification.id` against `specification.specId`, `intentSpecification.specKey` against
  `specification.specKey`, `expression.iri` against `specification.expressionIri`, and the body's context `serviceType` against
  `constraints.serviceType`. A missing or non-string copy on either side is a difference. `verification` stays `unverified`
  there, because its `contradicted` means "the deterministic reading contradicts".
- **The prompt's verbatim-copy sentence names `specKey`** next to the id and IRI (`prompts/intent-resolution.md:305`). The prompt
  already asks for the exact catalogue `specKey`. This closes a wording gap that matters now that a wrong copy is held.
- **Contract (explicit).**
  - There is one new `warnings[].reason` value, `REQUEST_BODY_INCONSISTENT`, and a new verdict hold with the same name. Both are
    additive: `reason` is `z.string()` (IR:323-328) and holds are `string[]`.
  - No MCP or REST schema text changes, and no reason is removed.
  - Behaviour: some results that offered `override: true` now refuse it (#378, #388), and some results that were
    `dispatch.ready: true` are now held (#391).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`:
  - "The result carries a per-field verification of the AI's reading" compares the `specKey` copies (#391).
  - "A contradicted specification or service type withholds dispatch; a contradicted operation or location only warns" becomes
    "... a contradicted operation refuses override; a contradicted location only warns" (#378).
  - A new requirement: a request body inconsistent with its own top level withholds dispatch when the deterministic reading has
    no value (#388).
  - The service-owned contradiction warnings requirement also covers the new reason.

  All of these were added by changes not yet archived: `verify-ai-reading-per-field`, `hold-on-contradicted-verification` and
  `compare-request-body-ids-in-verification`.
- `dispatch-confirmation-gate`: "One rule decides whether a hold's text offers override and whether dispatchIntent accepts it"
  gains `REQUEST_BODY_INCONSISTENT` (never) and the verification-made `OPERATION_DIVERGENCE` (never).

## Impact

- Code:
  - `src/tools/intent-reasoning-summary.ts`: `DeterministicSnapshot.specKey`, `snapshotDeterministic`, `compareReading`, a new
    pure body-consistency function, a new pure operation-contradiction function, and `SERVICE_OWNED_WARNING_REASONS`.
  - `src/tools/intent-resolution.ts`: `verificationContradictionWarnings`, `applyVerificationContradictions`,
    `DISPATCH_GATING_WARNING_REASONS`, `gatingWarningOffersOverride`, `resendInstructionOf` and their doc comments.
  - `prompts/intent-resolution.md`: one sentence.
  - `dispatchIntent` needs no code change: its refusals read the signed holds and `resendInstructionOf`
    (`src/tools/dispatch-intent.ts:380-413`).
- Tests:
  - Unit: the verification, AI-only, fail-closed gate, service-owned reasons and dispatchIntent override files, and a new focused
    file for #388. The shared harness's AI request body gains `specKey`.
  - Integration: AI-only cases and a body-only `specKey` case in `tests/integration/tools/ai-stub-resolve-intent.test.ts`.
- Docs: `docs/nlp-natural-language-guide.md` and `docs/analysis/intent-resolution-pipeline.md`.
- Supersedes, by maintainer decision:
  - #347 design D1 for the operation ("advisory only");
  - #374 design D1 (`specKey` not compared) and D4 (no self-consistency hold);
  - Engram #1053 and #1055, in part.
