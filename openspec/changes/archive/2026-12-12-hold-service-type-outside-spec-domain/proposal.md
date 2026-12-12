## Why

GitHub issue #430 (p3, severity low), found by the security audit of the #407 fix (`hold-spec-identity-outside-catalogue`,
`SPEC_NOT_IN_CATALOGUE`, PR #432). It is a residual gap that fix did not close and was not meant to. Line numbers are at `main`
`6ede24d9`: `src/tools/intent-resolution.ts` (IR), `src/tools/intent-reasoning-summary.ts` (SUM) and
`src/tools/service-type-registry.ts` (STR), unless another file is named.

`SPEC_NOT_IN_CATALOGUE` checks that the AI's `(specId, specKey, expressionIri)` equals ONE row of the specification catalogue,
where the catalogue is the union over every domain (#407 design D2). Two things are not checked:

- **The AI's service type is not compared with the catalogue at all.** On the AI-only branch of the merge (IR:2951-2975) the AI's
  `constraints.serviceType` is returned as written; `backfillTargetsConstraintsFromDefaults` (IR:2323) never touches it. #388 only
  requires the request body's copy to equal the top-level copy.
- **The row need not belong to the service type's domain.** A row of another domain is accepted on purpose (#407 D2). The unit
  test `tests/unit/tools/intent-resolution-spec-not-in-catalogue.test.ts:601-608` pins "an AI-only create naming the load
  balancer's row, a domain the deterministic path did not select" as not held.

Reproduced at `main` with the unit harness: the request "create surgical slice" with no location fails the deterministic path
(`LOCATION_NOT_PROVIDED`). The AI answers with the surgical slice's canonical service type (`surgical-connectivity`) and the load
balancer's complete row (`ispec-lb-001`, its key and its IRI), the same in both copies. The result carries only
`DETERMINISTIC_PATH_FAILED` and `LOCATION_NOT_GROUNDED`; the signed verdict has `withheld: [LOCATION_NOT_GROUNDED]` and
`noOverride: []`; `override: true` returns `needs_confirmation` with a token, and after confirmation IC-MS would receive a
surgical-slice Intent bound to the load balancer's specification. A service type no domain holds (`quantum-teleport` with the
surgical slice's row) behaves the same, and so does a domain ambiguity whose answer names the load balancer's row with a surgical
service type. Whether IC-MS rejects such a pair is not verifiable from this repository.

The issue's own severity argument stands: the result is held and a human confirms an override, and nothing dispatches without it.
What this change removes is the human's chance to confirm an Intent whose service type and specification belong to different
domains.

## What Changes

- **A new hold, `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`.** On the results `SPEC_NOT_IN_CATALOGUE` is eligible for (deterministic path
  has no specification; an Intent create or conditional write) whose top-level triple IS one catalogue row, the result's
  `constraints.serviceType` must belong to the domain of a row that triple equals. When it does not, the result is held under the
  new gating reason:
  - it is signed into the dispatch verdict and refuses override, so `dispatchIntent` refuses it with `HOLDS` without `override`
    and with `HOLD_NOT_OVERRIDABLE` with it;
  - it is service-owned, so an AI-written copy is dropped at ingress;
  - its message is fixed text that names the specification and the service type and never a value, and its re-send instruction
    is the one the specification and service type holds give.
- **A distinct reason, not a second trigger of `SPEC_NOT_IN_CATALOGUE`.** The two facts differ: here the triple IS one catalogue
  entry, so `SPEC_NOT_IN_CATALOGUE`'s fixed message would be false. #407 and #388 both took the maintainer's decision to add a new
  reason per fact rather than reuse one. The two reasons are mutually exclusive by construction (this one runs only when a row
  matched).
- **"Belongs to the domain" is the deterministic path's own grouping.** `buildDomainContexts` (IR:4170-4218) already groups the
  retrieved chunks into domain buckets (the lowercased parent directory of the chunk's uri, or `global`) and gives each its own
  `MultiDomainResolver`. A bucket's rows and its service types (the canonical values of its `serviceTypes` block, plus its
  non-empty `defaults.serviceType`) are exported next to the flat rows `SPEC_NOT_IN_CATALOGUE` already uses. No knowledge base
  call is added.
- **Exact strings, fail closed.** The service type is compared with `===` against the bucket's values: no trim, no case fold, no
  alias resolution (the choice #374, #391 and #407 made). A missing, empty or non-string service type is a difference. If the
  per-domain data is absent while a flat row matched, the result is held.
- **Nothing else changes.** `verification` keeps its shape and values. A result whose deterministic path resolved a specification
  is not checked (the per-field verification compares it). The prompts, `dispatchIntent`, the verdict format, the tokens and every
  other hold are unchanged. Neither #431 (which rows the catalogue holds) nor #493 (ingress validation) is part of this change.
- **Contract (explicit).**
  - One new `warnings[].reason` value, `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, and a new verdict hold with the same name. Both are
    additive: `reason` is `z.string()` (IR:335-340), `DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA.reason` is `z.string().optional()`
    (`src/tools/dispatch-intent.ts:163`) and holds are `string[]` (`src/tools/dispatch-verdict.ts:35-36`).
  - No MCP or REST schema text changes (`RESOLVE_INTENT_TOOL_*_SCHEMA`, `src/api/`, `schema/openapi.json`), no reason is removed,
    and the token stays v3 and the verdict v2.
  - Behaviour: some AI-only and domain-ambiguity creates that offered `override: true` now refuse it. A `bugfix` changelog
    fragment, as #407's.
- **Human design gate.** This unit's task treats a change to hold semantics as a human-design-gate item, so the PR is taken to
  green CI and a terminal review and is not merged; its description opens with a `## Human decision needed` section (design D5).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `resolution-reasoning-summary`:
  - a new requirement: an AI-path result whose service type does not belong to the domain of the catalogue entry it names
    withholds dispatch when the deterministic reading has no specification (#430). It narrows two scenarios of #407's
    requirement ("A correct entry of a domain the deterministic path did not select is accepted" and its override variant) to
    "when the service type belongs to that entry's domain";
  - "The contradiction warnings are the service's: an AI-written one never reaches the result" also covers the new reason.

  The open, unarchived change `name-replacedraft-in-reasoning-summary-spec` MODIFIES #407's requirement itself, so this change
  does not copy that requirement into a MODIFIED block (a second copy would be overwritten, or overwrite it, at archive time);
  tasks.md names the reconciliation for whoever archives.
- `dispatch-confirmation-gate`: "One rule decides whether a hold's text offers override and whether dispatchIntent accepts it"
  gains `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (never). No open change modifies this requirement.

## Impact

- Code:
  - `src/tools/intent-reasoning-summary.ts`: `ReasoningContext` gains an optional per-domain field next to the flat
    `specCatalogue` (SUM:147-155), a new pure check and its dispatch wrapper beside `specNotInCatalogue`
    (SUM:691-730), and `SERVICE_OWNED_WARNING_REASONS` (SUM:199-246) gains the reason.
  - `src/tools/intent-resolution.ts`: the catalogue out-parameter (IR:3602-3618, 4644-4651, 4786) also carries the per-domain
    buckets, and `verificationContradictionWarnings`, `ReadingChecks`, `applyVerificationContradictions`,
    `DISPATCH_GATING_WARNING_REASONS`, `gatingWarningOffersOverride`, `resendInstructionOf` and their doc comments change.
  - `src/tools/service-type-registry.ts`: none expected (`getCanonicalTypes()` and `getSpecifications()` are public).
  - `dispatchIntent` and `dispatch-verdict.ts` need no code change: they read the signed holds and `resendInstructionOf`.
- Tests:
  - Unit: the new cases in `intent-resolution-spec-not-in-catalogue.test.ts` (two of its AI-only rows move to the held lists), the
    three reason-set scanner tests, the `ReadingChecks` literals.
  - Integration: `tests/integration/tools/ai-stub-resolve-intent.test.ts` (the case at :1414-1434 flips).
- Docs: `docs/nlp-natural-language-guide.md` and `docs/analysis/intent-resolution-pipeline.md`. A changelog fragment.
- Supersedes nothing. It extends #407's rule (Engram `architecture/spec-not-in-catalogue-hold`, which already lists this as a known
  limit, follow-up #430) and sits beside #388's and #391's. Related and not part of it: #431 (the rows the catalogue holds) and
  #493 (ingress validation).
