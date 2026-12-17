## Context

See proposal.md for the problem and its reproduction. Line numbers are at `main` `6ede24d9`: `src/tools/intent-resolution.ts` (IR),
`src/tools/intent-reasoning-summary.ts` (SUM), `src/tools/service-type-registry.ts` (STR).

What exists today:

- **The #407 hold.** `specNotInCatalogue(snapshot, result, catalogue)` (SUM:710-717) returns `false` when `snapshot.specId` is
  defined, `true` when any of the three top-level values is not a non-empty string, else `!rows.some(all three ===)`. Its dispatch
  wrapper `specNotInCatalogueForDispatch(context, result)` (SUM:727-730) applies `dispatchReadingSnapshot`'s eligibility. The only
  caller is `applyVerificationContradictions` (IR:5327-5352, the check at :5342), which runs after `applyReasoningFields`.
- **The rows are flat.** `buildDomainContexts` (IR:4170-4218) buckets the retrieved chunks by `extractDomainKeyFromUri` (the
  lowercased name of the uri's parent directory, or `global`; IR:4161-4168) and gives each bucket its own `MultiDomainResolver`
  (:4202-4203). Each `DomainResolutionContext` (IR:3732) exposes `domainKey`, `defaults` (with `defaults.serviceType`),
  `serviceAliases`, `specPatterns` and `resolver`; `resolver.getSpecifications()` (STR:368) is the bucket's rows and
  `resolver.serviceTypeRegistry.getCanonicalTypes()` (STR:114, the registry is public at STR:331) its canonical service types.
  Only the union of the rows is exported (IR:4786, into `specCatalogueRef`; copied at IR:3618), and `ReasoningContext.specCatalogue`
  is a flat `Specification[]` (SUM:147-155). The bucket membership is lost there.
- **"Canonical" service type** is the VALUE side of a bucket text's `"serviceTypes": {"alias, alias": "canonical"}` block
  (STR:85-93), stored exactly as written; only the aliases are lowercased (STR:65-80), and `isRegistered(canonical)` (STR:106) is
  exact. The deterministic path's own service type is `resolve(alias).serviceType || defaults.serviceType` (IR:4910-4912), and
  domain selection falls back to `defaults.serviceType` (IR:4420).
- **The AI's service type** is `result.constraints.serviceType` (top level) and
  `requestBody.expression.expressionValue.context.constraints.serviceType` (body; SUM:362). Ingress requires only a truthy
  top-level one for non-exempt operations (IR:990-994); nothing normalises it. #388 (SUM:640-665) pairs the two copies when
  `snapshot.serviceType` is undefined, so checking the top level covers the body: a body copy that differs is
  `REQUEST_BODY_INCONSISTENT`'s.
- **No reusable "#391 domain comparison" exists.** #391 compares the AI's `specKey` with the deterministic reading (`compareReading`,
  SUM:573-595); inside #407's eligible set the deterministic path has no value. It pairs a service type and a specification only by
  construction: both come from the one selected context's resolver (IR:4901-4912).
- **Real knowledge bases** (the `im` baseline KB, a submodule empty in this worktree): one row per domain, and each domain's
  `defaults.serviceType` is one of its canonical values. No canonical value repeats across domains. A service type is shared by
  several rows only as two aliases of one canonical value.

## Goals / Non-Goals

**Goals:**
- An AI-path result whose triple IS a catalogue row, but whose service type is not one of that row's domain's, is held without
  override, signed into the verdict like the other service-owned holds.
- No knowledge base call, no schema change, no token or verdict version change, no change to a result the check does not cover.
- The reproduction in proposal.md (surgical-slice service type with the load balancer's row; a service type no domain declares)
  turns from `needs_confirmation` into `HOLD_NOT_OVERRIDABLE`.

**Non-Goals:**
- Which rows the catalogue holds (#431): the buckets are the deterministic path's own grouping and stay so.
- Ingress validation of the AI's required fields (#493).
- Comparing the request body's copies with the catalogue (#388's rule), changing `verification`, or resolving an alias to its
  canonical value.
- A deterministic reading that has a specification: `compareReading` already compares the service type there (#391).

## Decisions

### D1. A new reason, `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (option A), not a second trigger of `SPEC_NOT_IN_CATALOGUE` (option B)

Option A adds one service-owned, non-overridable, gating reason and its fixed message. It joins `DISPATCH_GATING_WARNING_REASONS`
(IR:1700-1726) and `SERVICE_OWNED_WARNING_REASONS` (SUM:199-246), not the post-merge set; `gatingWarningOffersOverride` (IR:1499-1529)
returns `false` for it, so it is signed into `noOverride`; `resendInstructionOf` (IR:1474-1497) returns the specification and
service type instruction; `ReadingChecks` (IR:5240-5254) gains a required boolean; `verificationContradictionWarnings`
(IR:5256-5325) pushes it after `SPEC_NOT_IN_CATALOGUE`.

Why: #407 D1 gave the argument ("another reason's text would be false for this fact") and the maintainer decided it for #407 and
#388: a distinct reason per fact. Here the triple IS one entry, so `SPEC_NOT_IN_CATALOGUE`'s fixed message ("does not match one
entry of the specification catalogue") would be false. Each reason keeps a message that is true for its own fact, and a log or a
caller can tell the two facts apart.

Alternative B, a second trigger on `SPEC_NOT_IN_CATALOGUE`: touches fewer places (no set, override-rule, re-send, `ReadingChecks`
or scanner edits), because it adds one condition to the existing wrapper. Rejected because it needs a message decision it cannot
win: keep the text and it is false for the new fact; broaden it ("The specification and service type this result returns do not
match one entry of the specification catalogue.") and #407 D3's fixed message is rewritten, which is pinned in
`intent-resolution-spec-not-in-catalogue.test.ts:347,375`, the integration constant (`ai-stub-resolve-intent.test.ts:447-455`),
`docs/nlp-natural-language-guide.md:335`, `openspec/specs/resolution-reasoning-summary/spec.md:1172` and the open change's copy of
it. Rewriting an archived design decision is the more expensive and the riskier route; the places A adds are all mechanical and
mirror #407's.

The message is fixed text true for its fact, with no value in it: "The service type this result returns does not belong to the
domain of the specification it names." followed by `withheldClosingSentence` (IR:1537-1540), which for a non-overridable hold is
" Dispatch is withheld. " plus the re-send instruction. The label argument is `CONTRADICTED_FIELD_LABELS.serviceType`.

### D2. The rule: eligibility, the pairing and the canonical set

- **Eligibility is `SPEC_NOT_IN_CATALOGUE`'s**: `dispatchReadingSnapshot` (SUM:610-616) with `snapshot.specId` undefined (an Intent
  create or conditional write; a read, a destructive operation, an authoring result and `replaceDraft` carry no reasoning block
  and are not eligible). Where the deterministic path selected a specification, `compareReading` compares the service type
  already (`snapshot.serviceType` is undefined whenever `snapshot.specId` is, so the two never double-hold).
- **It runs only when the triple IS a catalogue row.** When no row matches, `SPEC_NOT_IN_CATALOGUE` already holds without override;
  gating on "a row matched" makes the two reasons mutually exclusive by construction, adds nothing for an empty or absent
  catalogue (`emptyPasses`, `KB_UNAVAILABLE`, a delete) and so leaves the 24 `emptyPasses` fixtures #407 already updated alone.
  A prototype of this rule over the 61 unit files that touch the hold path (4415 tests, all green at baseline) turned exactly 4
  tests red, all in `intent-resolution-spec-not-in-catalogue.test.ts` (the two accepted rows at :603 and :618, each run under :726
  and :835), none elsewhere.
- **The pairing is an exists-quantifier**: held unless some bucket `D` exists whose rows hold the matched triple (strict `===` on
  all three values) AND whose service types contain `result.constraints.serviceType` by strict `===`. This covers both halves of
  the issue (a service type canonical nowhere; a row of another domain) and needs no special case for a service type declared by
  two domains or a row held by two buckets.
- **A bucket's service types** are `resolver.serviceTypeRegistry.getCanonicalTypes()` (the canonical VALUES of its `serviceTypes`
  block) plus its non-empty `defaults.serviceType`. The default is included because the deterministic path can itself emit it
  (IR:4912) and domain selection falls back to it (IR:4420); in the knowledge bases read the two coincide, so it matters only when a
  bucket's `serviceTypes` chunk was not retrieved (D6).
- **Exact strings.** No trim, no case fold, no alias resolution: the choice #374, #391 and #407 all made. The prompt asks for
  canonical values, so an alias ("surgical slice") is held; that fails closed.
- **A missing, empty or non-string service type is a difference**: held, never thrown. A falsy one never reaches the handler
  (ingress, IR:990-994); a truthy non-string one also gets `REQUEST_BODY_INCONSISTENT` (`sameNonEmptyString`, SUM:648).
- **Domain ambiguity.** The AI's row and service type of one candidate domain pass; a row of one candidate and the service type of
  another are held (prototype-verified).

### D3. The data and where the check sits

- The deterministic path writes per-bucket `{ serviceTypes, rows }` next to the flat rows it already writes right after
  `buildDomainContexts` (IR:4786, into `specCatalogueRef`, copied once at IR:3618; the refs at IR:3605 and :4644-4651). It exists
  on every exit after the parse (ambiguity :4818, `LOCATION_NOT_PROVIDED` :4883, `SPEC_NOT_FOUND` :4928, no service type :4932) and
  is absent on `KB_UNAVAILABLE` (:4778) and the pre-search exits, exactly like the flat rows. It is an extra field on
  `specCatalogueRef` (or a sibling positional out-parameter, the coder's choice; the shape is `{ serviceTypes: string[], rows:
  Specification[] }[]`, no domain key is needed or exposed).
- `ReasoningContext.specCatalogue` stays the flat `Specification[]`, so `specNotInCatalogue` and its pure tests keep their
  signature. `ReasoningContext` gains one new optional field for the per-domain data (SUM:147-155).
- The new pure check is a sibling of `specNotInCatalogue` (SUM:691-730): `(snapshot, result, catalogue, domains) => boolean`, with
  a dispatch wrapper beside `specNotInCatalogueForDispatch`. It is called in `applyVerificationContradictions` next to the existing
  check (IR:5342), with the same eligibility. It does not read `result.verification`, so a display-step failure cannot drop it
  (#347 D5), and it does not mutate the result.
- **Fail closed.** If the triple matched a flat row but the per-domain data is absent (`undefined` or empty), the check reports a
  difference. The two are written at the same site, so this only happens in a hand-built test context. The coder reports any
  fixture fallout from it instead of weakening the rule; a test that builds a context by hand gets its per-domain data.
- No change to `src/tools/service-type-registry.ts` is expected (`getCanonicalTypes()`, `getSpecifications()` and the public
  `serviceTypeRegistry` are enough).

### D4. Contract, versions and the changelog

Additive and bugfix-class, like #407's (its D4):
- Reasons are free strings: `RESOLUTION_ERROR_SCHEMA.reason: z.string()` (IR:335-340), `DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA.reason:
  z.string().optional()` (`dispatch-intent.ts:163`), verdict holds `string[]` (`dispatch-verdict.ts:35-36`, `isStringArray` :136). No
  closed enum names a reason: the `z.enum` uses in IR (:353, :397-411) are service, reasoning and verification statuses. No reason is
  named in `schema/openapi.json`, `catalogue/*.yaml` or `src/api/`.
- Hold reasons are inside the signed verdict payload (`withheld` and `noOverride`), as data. The token stays v3 and the verdict v2
  (`VERDICT_VERSION`, `dispatch-verdict.ts:58`; Engram #350). A verdict signed before this change stays valid until its token
  expires. `dispatchIntent` reads `verdict.noOverride` generically and maps `resendInstructionOf`
  (`dispatch-intent.ts:421-425`), so it needs no code change.
- Behaviour change, stated in the PR and the changelog fragment: some AI-only and domain-ambiguity creates that offered
  `override: true` now refuse it (`HOLD_NOT_OVERRIDABLE`, no token). Every result this newly holds is already held (an ungrounded
  location, `AI_ONLY_UNCORROBORATED`, `DOMAIN_AMBIGUITY_DIVERGENCE`), so the visible change is the refused override.
- Changelog fragment: `changelog.d/hold-service-type-outside-spec-domain.bugfix.md` (precedent
  `changelog.d/hold-spec-identity-outside-catalogue.bugfix.md`), not `breaking`.

### D5. Human design gate: it applies, by this unit's instruction

AGENTS.md's "Human design gate" read condition by condition would not trigger: no published contract breaks (D4), the security
model is hardened within, not changed (who is authenticated and how tokens and signatures work do not change; it adds a refusal
case to an existing service-owned, non-overridable mechanism, like #388 and #407), no ownership boundary moves, no dependency or
migration is added, and Engram `architecture/spec-not-in-catalogue-hold` (#1082) lists this very gap as a known limit (follow-up
#430), so it extends that decision and supersedes nothing. The issue offers both a new hold and an extension of
`SPEC_NOT_IN_CATALOGUE` "with a decision on its message", but it is not marked "decision needed", unlike #388 and #391.

This unit's task nevertheless says to treat a change to hold semantics or the MCP/REST contract as a human-design-gate item, and
this change adds a hold and refuses an override that is accepted today. The task wins on whether to stop. So the PR goes to green
`mirror-ci` and a terminal Cross-Agent Review and is NOT merged. Its description opens with a `## Human decision needed` section:
- **Question**: is option A (a new reason) accepted over B (a second trigger of `SPEC_NOT_IN_CATALOGUE`), and is it accepted that
  results which offer `override: true` today now refuse it?
- **Options**: A, B with a kept message (false for the new fact), B with a broadened message (rewrites #407 D3).
- **Recommendation**: A.

### D6. The spec deltas and the archive order

- The new rule is an ADDED requirement of `resolution-reasoning-summary`. The open, unarchived change
  `name-replacedraft-in-reasoning-summary-spec` (4/4 tasks done) MODIFIES #407's requirement ("A specification that is not one
  catalogue row withholds dispatch when the deterministic reading has no specification", its spec.md:614 onwards) and six others
  of the same capability, so this change must not carry a MODIFIED copy of that requirement: whichever archived second would
  overwrite the other. The two #407 scenarios this change narrows ("A correct entry of a domain the deterministic path did not
  select is accepted", "A correct catalogue entry keeps today's holds") are narrowed in the ADDED requirement's own text instead,
  and stay true as written of the reason they name.
- Two requirements are MODIFIED because no open change touches them and their texts enumerate reasons: "The contradiction warnings
  are the service's: an AI-written one never reaches the result" (resolution-reasoning-summary) and "One rule decides whether a
  hold's text offers override and whether dispatchIntent accepts it" (dispatch-confirmation-gate). Both are copied in full, as the
  precedent #407 did.
- Archive order: `name-replacedraft-in-reasoning-summary-spec` before this change if possible, then reconcile the wording of the
  two narrowed scenarios in the main spec (tasks.md 7.3).

## Risks / Trade-offs

- **[Partial retrieval holds a correct pair.]** A bucket with rows but no retrieved `serviceTypes` chunk (and no
  `defaults.serviceType`) has no service types, so a correct pair is held without override. → It fails closed, the same exposure as
  #407's top-40 limit; the defaults inclusion (D2) covers the common shape, and the CI knowledge bases are complete. The warning
  tells the caller to re-send naming the specification and service type. A follow-up issue only if a miss is demonstrated on a real
  knowledge base.
- **[The buckets are uri directories, not real domains (#431).]** A row ingested under another directory joins that bucket, and a
  service type declared there counts for it. → Not widened by this change: the same trust the deterministic path's own lookup places
  in those chunks, and #431 would make the grouping more trustworthy. This change depends on that grouping the way #407 does.
- **[More overrides refused.]** A result whose service type does not belong to its row's domain used to offer `override: true`. →
  Each is a result the service has evidence against (the catalogue it parsed pairs that row with other service types). Stated in the
  PR, the changelog and the human gate (D5).
- **[A live model writes an alias or another casing of the service type.]** → Held, fail closed (D2). The prompt asks for the
  canonical values; the PR's live-AI CI jobs are the check, and the PR reports their outcome. How often a model alters one is not
  verified.
- **[Failure mode: an AI answer written to avoid the check.]** → The check reads the top-level service type and compares it with
  evidence the service parsed. The AI's copy of the reason is dropped at ingress, and the hold is never marked overridable. A body
  that disagrees with a correct top level is `REQUEST_BODY_INCONSISTENT`'s.
- **[Failure mode: a malformed service type.]** → Defensive reads: a missing, empty, non-string or object-less value is a difference,
  held rather than `INTERNAL_ERROR`.
- **[Failure mode: the display step failed.]** → The check does not read `result.verification` and runs after the display step.
- **[Failure mode: data drift between the catalogue the service parsed and the one IC-MS holds.]** → Not detectable here, as in #407.
- **[Unit fixture fallout.]** The prototype found exactly 4 red tests (D2), all the AI-only rows that name the load balancer's
  row with a surgical service type. Option A adds the mechanical edits #407 needed for a new reason: the three reason-set scanners
  (`intent-resolution-service-owned-warning-reasons.test.ts` exact set and its "twenty" title; `intent-resolution-divergence-gate.test.ts`
  scenarios and per-reason maps; `intent-resolution-merge.test.ts` `HOLD_ROWS` and the length assertion) and seven `ReadingChecks`
  literals. → Edited in the same change, run one file at a time.
- **[Merge conflicts.]** #431 would edit `buildDomainContexts`, `extractDomainKeyFromUri` and `SpecCatalogueResolver.extractFromKBText`
  (IR:4161-4218, STR:161-178) and possibly the catalogue write at IR:4786, where this change also edits; #493 touches only
  `validateAIResolvedResult` (IR:986-1000), which this change does not. Neither has an open PR or branch. → Keep this change's
  edit at IR:4786 to the one new field, so a later rebase of #431 is a small conflict.

## Migration Plan

- No data migration and no configuration. The change deploys with the server image.
- Rollback is a revert. The gap reopens: such a result is overridable again. Verdicts signed before the rollback stay valid until
  their tokens expire, and a verdict that names `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` is still refused by the reverted `dispatchIntent`
  as an unknown reason that refuses override (it reads `noOverride` generically, as for #407).
- OpenSpec archive order: see D6.
