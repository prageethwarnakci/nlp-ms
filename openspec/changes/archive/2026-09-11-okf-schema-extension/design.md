## Context

Milestone 1 (`src/core/frontmatter.ts`, PR #110) already parses/strips frontmatter and defines
`Frontmatter` with PRD #43's seven fields (`src/core/frontmatter.ts:12-20`). `nlp-kb-README.md`
(`examples/knowledgebase/im/baseline/nlp-kb/README.md:111-116`) documents `domain` as "Intent domain
scope (e.g. `load-balancer`)" and `schema` as an internal per-document shape version, independent of
OKF's own versioning — both already settled, unchanged by this design.

Actual current KB content (`examples/knowledgebase/im/baseline/nlp-kb/*/resolution-config.md`) has no
existing analog for `scope`, `service`, `trust-level`, or `lifecycle-state` in frontmatter — these are
genuinely new. `scope`'s meaning was ambiguous between "access/visibility" and "a grouping above
domain"; confirmed with the user as **access/visibility scope** (e.g. who/what may retrieve a
document), which is a materially different axis from the existing `domain` field (topical grouping)
and ties directly into PRD #108's deferred governance/access-control constraint (`prds/108-*.md`,
Deferred to Design Phase section).

## Goals / Non-Goals

**Goals:**
- Define exact type, requiredness, and default for each new field, per PRD #108's explicit
  "requiredness is a design-time decision, not settled here" instruction.
- Keep the validator (`scripts/validate-kb-frontmatter.ts`) as the single source of truth, reused
  unchanged in shape by both CI and ingestion-time validation (Milestone 2's own success criterion).
- Define a migration/backfill plan concrete enough that no existing document silently falls through
  the new rules with an accidental default.

**Non-Goals:**
- Enforcing `scope`-based access control on retrieval — that's the governance/access-control
  constraint PRD #108 defers to "before the Metadata-filtered search milestone ships" (Milestone 4),
  not this one. This change only defines and validates the field.
- Storing any of these fields in the Qdrant payload — Milestone 3.
- Deciding the reranking-relevant "high-signal fields for embedding" open question — PRD #108's own
  Open Questions section defers this explicitly; out of scope here too.

## Decisions

### 1. Field set and requiredness

| Field | Type | Requiredness | Default when absent | Applies to |
|---|---|---|---|---|
| `scope` | enum: `public` \| `internal` \| `restricted` | **Required** on every document, all types | none — see Migration Plan (backfill, not a validator default) | all |
| `service` | `string[]` | **Required** when `type: intent-resolution-config`; not applicable otherwise | n/a (not required) | `intent-resolution-config` |
| `trust-level` | enum: `authoritative` \| `draft` \| `deprecated` | Optional | `authoritative` | all |
| `lifecycle-state` | enum: `active` \| `retired` | Optional | `active` | all |
| `constraints` | object, e.g. `{ availability?: number, latencyMs?: number }` — numeric sub-fields only, extensible | Fully optional, no required sub-fields | absent = no declared constraint (not `0`) | any, informational |
| `okf-version` | string, `^\d+\.\d+$` (e.g. `"1.1"`) | Optional; validated for shape only when present | absent = treated as PRD #43's original baseline (`"1.0"`) | all |

Rationale per field:
- **`scope` required, no silent default**: it's the access-control-relevant field. PRD #108's
  Migration & Rollback section is explicit that a default here must be "documented... not an
  accidental one" — for a field this consequential, a validator-level implicit default is exactly
  the "accidental" failure mode being warned against. Making it required forces every document
  (including backfilled ones) to carry an explicit, reviewed value. Alternative considered: optional
  with a default of `public` (least friction) — rejected because it fails open on exactly the field
  that governs access, the opposite of what a security-relevant default should do.
- **`service` required only for `intent-resolution-config`**: every existing `resolution-config.md`
  already declares a `serviceTypes` mapping in its body (e.g.
  `examples/knowledgebase/im/baseline/nlp-kb/surgical-slice/resolution-config.md:16-23`), so lifting
  the normalized value(s) into frontmatter is a real backfill, not an invented one, and Milestone 4's
  metadata-filtered search needs `service` specifically on resolution configs to be useful. Other
  types (`location-registry`, `kb-index`, `intent-spec-catalogue`) have no natural single service
  type, so it stays not-applicable there rather than forcing an empty/meaningless value.
- **`trust-level` optional, defaults to `authoritative`**: every document in the current baseline KB
  is live production content actively used by resolution — defaulting new/untouched documents to
  `draft` would misrepresent their actual status. Alternative considered: default `draft` (safer
  posture) — rejected because it's factually wrong for the entire existing corpus and would require
  every file to be touched just to correct a wrong default, which is worse than choosing the
  factually accurate default up front.
- **`lifecycle-state` optional, defaults to `active`**: this is the exact default PRD #108's
  Migration & Rollback section requires be decided explicitly (not this design inventing new scope —
  the PRD names this decision point directly). `active` reflects that the whole existing corpus is
  currently serving live queries.
- **`constraints` fully optional**: PRD #108 itself gives the counter-example — "a
  `resolution-config.md` may have no meaningful `availability` constraint" — so requiring it, or
  defaulting to `0`, would both misrepresent absence-of-constraint as a real value.
- **`okf-version` optional, shape-validated only**: requiring presence now would fail every existing
  document simultaneously with no functional benefit yet (nothing reads this field until a future
  schema revision needs to distinguish versions). Validating its *shape* when present catches typos
  without forcing an immediate repo-wide edit.

### 2. Validator reuse at ingestion time

`scripts/validate-kb-frontmatter.ts:31-61` (`validateFile()`) currently takes a file path and reads
from disk. `src/core/knowledge-ingestion.ts`'s `ingestKnowledgeDocument()` (Milestone 1) already has
the parsed `Frontmatter` object in hand post-`splitFrontmatter()`, not a file path. Decision: extract
the field-level checks in `validateFile()` into a `validateFrontmatter(frontmatter: Frontmatter):
string[]` function that operates on the already-parsed object (the link-checking and file-existence
logic in `validateFile()` stays file-path-based, since links aren't meaningful at ingestion time).
`validateFile()` becomes a thin wrapper: read file → `extractFrontmatter()` → `validateFrontmatter()`
+ link checks. `ingestKnowledgeDocument()` calls `validateFrontmatter()` directly on the object it
already parsed, and rejects ingestion (no chunks written) on any returned error — consistent with the
parse-before-delete ordering PR #110's review already established.

Alternative considered: keep `validateFile()` file-path-only and have ingestion write the content to a
temp file just to reuse it — rejected as needless I/O and coupling to the filesystem for a check that
doesn't need it.

### 3. Backfill and validator-tightening land together

Both the `scope`-required backfill (every `nlp-kb` doc) and the `service`-required backfill (every
`resolution-config.md`) ship in the same PR as the validator change that starts enforcing them.
Landing the validator change first would break CI on every existing KB file the moment it merges,
before backfill lands; landing backfill first with no enforcement risks documents drifting back out of
compliance before the validator catches up. Alternative considered: two sequential PRs (backfill,
then enforcement) — rejected for the CI-red-window risk with no compensating benefit, since both
changes are small and reviewed together anyway.

## Risks / Trade-offs

- **[Risk]** Backfilling every document to `scope: internal` could look like a behavior change if a
  reader assumes `scope` is already enforced. **Mitigation**: this design defines the field only;
  Non-Goals states explicitly that no retrieval-time enforcement ships here, and the PR description
  will call that out so it isn't mistaken for an access-control rollout.
- **[Risk]** Requiring `service` only for `intent-resolution-config` could miss a future type that
  also has a natural service type. **Mitigation**: the validator's per-type requiredness check is a
  single conditional, trivially extended if a new type needs it — not a structural constraint.
- **[Risk]** `trust-level`/`lifecycle-state` defaults apply silently to every pre-existing document at
  once. **Mitigation**: both defaults are the factually correct state for the current corpus (see
  Decisions above), not placeholders standing in for an unknown; a future document that genuinely is a
  draft or should be retired must set the field explicitly — the default only covers documents that
  predate the field's existence.
- **[Risk]** A `PUT` re-ingest with invalid frontmatter can still destroy the previously-valid chunks
  at a URI, confirmed live during implementation: `src/interfaces/rest-api.ts` (~line 1452-1489, the
  `PUT`-as-upsert handler) deletes a URI's existing chunks as a step *before* calling
  `ingestKnowledgeDocument()` at all — outside this change's `validateFrontmatter()` wiring entirely.
  So while an invalid document's own content is never written (the requirement this change actually
  implements), a previously-valid version can still be lost. **Mitigation**: this is the same
  atomic-cutover gap PRD #108's own Migration & Rollback section already names as unresolved and
  explicitly defers to the "Document lifecycle/versioning" milestone's design (a full
  write-then-activate-then-retire sequence needs to replace the current
  delete-then-write ordering at the REST layer, not just the ingestion-core layer this change
  touches) — not something this change's scope (schema + validation) can or should absorb. Tracked
  here so Milestone 6's design starts from a confirmed file:line pointer instead of rediscovering it.

## Migration Plan

- Ship in one PR: extend `Frontmatter` (`src/core/frontmatter.ts`), extend
  `validateFrontmatter()`/`validateFile()` (`scripts/validate-kb-frontmatter.ts`), backfill `scope`
  into every `nlp-kb/**/*.md` file, backfill `service` into every `*/resolution-config.md` file, wire
  `validateFrontmatter()` into `ingestKnowledgeDocument()`.
- No Qdrant payload or index changes in this change (Milestone 3's job) — nothing to migrate there
  yet.
- **Rollback**: revert the PR. The change is additive-only to `Frontmatter` (no field removed or
  retyped) and the validator tightening is confined to this PR's own backfilled content, so reverting
  restores exactly Milestone 1's validated state with no data loss — existing ingested Qdrant chunks
  are untouched either way since this change doesn't touch the payload.

## Open Questions

- Exact `trust-level` enum beyond `authoritative` / `draft` / `deprecated` (e.g. a future
  `community`/`experimental` tier) — can be extended additively later without breaking this contract;
  not needed until a concrete use case for a fourth tier exists.
- Whether `service` values should be validated against IC-MS/ID-MS's actual resolved service-type
  catalog (cross-service consistency) versus staying free-form strings validated only for
  presence/shape — staying free-form for this change; revisit if drift between KB-declared and
  actually-resolved service types becomes a real problem.
