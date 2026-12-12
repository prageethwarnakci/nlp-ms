## Why

GitHub issue #407 (p2, severity low), found by the security audit (SA-001) of the #378/#388/#391 change
(`close-contradicted-reading-gaps`, PR #410). Line numbers are at `main` `7bd4de0b`: `src/tools/intent-resolution.ts` (IR),
`src/tools/intent-reasoning-summary.ts` (SUM) and `src/tools/service-type-registry.ts` (STR), unless another file is named.

When the deterministic path has no specification, nothing checks that the AI's specification identity is one the catalogue
lists:

- #388's `REQUEST_BODY_INCONSISTENT` only checks that each request-body copy equals the result's own top-level copy
  (`inconsistentBodyFields`, SUM:645). The AI path's ingress only checks that `specId` is truthy (IR:988).
- So an answer that mixes catalogue rows the same way in both copies passes every check. An example is spec A's id and IRI with
  spec B's `specKey`, or a self-consistent id, key and IRI the catalogue does not hold at all.
- On an AI-only create that names a location, such a result is held only by the overridable `LOCATION_NOT_GROUNDED`. `override:
  true` is accepted, and after human confirmation the body is sent with a `specKey` that does not belong to its id. IC-MS
  authorises by `specKey` (ADR-021); that IC-MS rejects the pair (IC-AC-002 `INTENT_SPECIFICATION_KEY_MISMATCH`) is not verified
  from this repository. The confirmation text shows the `specKey`, but nothing points out the mismatch.
- When the deterministic path does resolve a specification, #391 already compares the `specKey` against it, so the gap exists
  only where the deterministic reading has no specification.

The maintainer decided (comment on #407): add a new, distinct, non-overridable hold reason for an AI-path specification triple
that matches no single catalogue row, rather than reusing `REQUEST_BODY_INCONSISTENT`, and sign it into the verdict like the
other service-owned holds. It is an additive contract change, like #388's. This change names the reason `SPEC_NOT_IN_CATALOGUE`.

## What Changes

- **A new hold, `SPEC_NOT_IN_CATALOGUE`.** When the deterministic path has no value for the specification, the result's top-level
  `specification.{specId, specKey, expressionIri}` must equal one row of the specification catalogue on all three values. When no
  single row matches, the result is held under the new gating reason:
  - it is signed into the dispatch verdict and refuses override, so `dispatchIntent` refuses it with `HOLDS` without `override`
    and with `HOLD_NOT_OVERRIDABLE` with it;
  - it is service-owned, so an AI-written copy is dropped at ingress;
  - its message is fixed text that names the specification and never a value, and its re-send instruction is the one the
    specification and service type holds give.
- **The catalogue rows are the deterministic path's own.** The rows `SpecCatalogueResolver` parses (STR:161-178) from the knowledge
  base chunks the deterministic path already fetched are returned for every domain, not only the selected one, so a triple mixing
  two domains' rows is checked against all of them. No knowledge base call is added.
- **An empty or absent catalogue holds too.** With no rows no single row matches, so the result is held (fail closed). That
  includes the exits where the deterministic path never searched the knowledge base.
- **Nothing else changes.** `verification` keeps its shape and values. A result whose deterministic path resolved a specification
  is not checked by this rule (the per-field verification compares it). The prompts, `dispatchIntent`, the verdict format and
  the tokens are unchanged.
- **Contract (explicit).**
  - There is one new `warnings[].reason` value, `SPEC_NOT_IN_CATALOGUE`, and a new verdict hold with the same name. Both are
    additive: `reason` is `z.string()` (IR:330-335) and holds are `string[]` (`src/tools/dispatch-verdict.ts:35-36`).
  - No MCP or REST schema text changes, and no reason is removed.
  - Behaviour: some AI-only results that offered `override: true` now refuse it.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`:
  - a new requirement: an AI-path specification that is not one catalogue row withholds dispatch when the deterministic reading
    has no specification (#407);
  - "The contradiction warnings are the service's: an AI-written one never reaches the result" also covers the new reason.

  Both target requirements that `close-contradicted-reading-gaps` adds or modifies and that is not yet archived.
- `dispatch-confirmation-gate`: "One rule decides whether a hold's text offers override and whether dispatchIntent accepts it"
  gains `SPEC_NOT_IN_CATALOGUE` (never). Its text is the one `close-contradicted-reading-gaps` modifies.

## Impact

- Code:
  - `src/tools/service-type-registry.ts`: one accessor on `MultiDomainResolver` that returns the rows its `SpecCatalogueResolver`
    parsed.
  - `src/tools/intent-reasoning-summary.ts`: `ReasoningContext` gains the catalogue rows, a new pure check and its dispatch
    wrapper, and `SERVICE_OWNED_WARNING_REASONS` gains the reason.
  - `src/tools/intent-resolution.ts`: `intentRegexResolution` returns the rows through an out-parameter, `doIntentResolution`
    records them, and `verificationContradictionWarnings`, `ReadingChecks`, `applyVerificationContradictions`,
    `DISPATCH_GATING_WARNING_REASONS`, `gatingWarningOffersOverride`, `resendInstructionOf` and their doc comments change.
  - `dispatchIntent` and `dispatch-verdict.ts` need no code change: they read the signed holds and `resendInstructionOf`
    (`src/tools/dispatch-intent.ts:380-420`).
- Tests:
  - Unit: a new focused file for #407, the three reason-set scanner tests, the `ReadingChecks` literals, and the AI-only fixtures
    that now meet the hold.
  - Integration: a new phase of `tests/integration/tools/ai-stub-resolve-intent.test.ts`.
- Docs: `docs/nlp-natural-language-guide.md` and `docs/analysis/intent-resolution-pipeline.md`. A changelog fragment.
- Supersedes nothing. It extends #388's rule (design D3 of `close-contradicted-reading-gaps`) and #391's, and Engram #1053.
