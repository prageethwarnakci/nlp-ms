## Why

PRD #108 Milestone 1 (`src/core/frontmatter.ts`, merged pending CI on PR #110) parses and strips
leading YAML frontmatter before chunking, but only carries forward PRD #43's original seven fields
(`type`, `title`, `description`, `tags`, `timestamp`, `domain`, `schema` —
`scripts/validate-kb-frontmatter.ts:5` `VALID_TYPES`, `src/core/frontmatter.ts:12-20`
`Frontmatter` interface). PRD #108's later milestones (metadata-filtered search, hybrid retrieval,
lifecycle/versioning) all depend on structured fields — `scope`, `service`, `trust-level`,
`lifecycle-state`, and declared numeric constraints (e.g. availability/latency) — that don't exist
in the schema yet, and PRD #108 explicitly defers "what's required vs. optional-with-default vs.
conditionally-required" to a design doc rather than presupposing "all required" (PRD #108, Schema
Extension section). This change is that design doc turned into a concrete, versioned schema and
validator extension, so Milestone 3 (structured Qdrant payload) has a field set to build on instead
of an open question.

## What Changes

- Extend `Frontmatter` (`src/core/frontmatter.ts:12-20`) with `scope`, `service`, `trust-level`,
  `lifecycle-state`, and a declared-numeric-constraints field, each with an explicit
  required/optional-with-default/conditionally-required rule (not "all required").
- Introduce an `okf-version` frontmatter marker so future schema revisions can be distinguished from
  documents written against this version.
- Extend `scripts/validate-kb-frontmatter.ts`'s `validateFile()` (currently lines 31-61) to enforce
  the new fields' rules, reusing the same function both in CI (`.github/workflows/validate-kb.yml`,
  unchanged wiring) and — per PRD #108's ingestion-time validation requirement — from
  `src/core/knowledge-ingestion.ts`'s `ingestKnowledgeDocument()` (`splitFrontmatter()` call already
  landed in Milestone 1; this change adds the validation call after it, before any chunk is written).
- Backfill existing `nlp-kb` documents' frontmatter where the new rules require a value with no
  usable default.
- Update `nlp-kb-README.md` (the `im` submodule) to document the extended schema.
- Add a changelog fragment for the schema/validator extension.

Explicitly **not** in this change (deferred to later PRD #108 milestones, per the parent PRD's own
Non-Goals): storing these fields in the Qdrant payload (Milestone 3), structured search filters
(Milestone 4), reranking (Milestone 5), lifecycle/versioning state transitions (Milestone 6) — this
change defines and validates the schema only; it does not change what ingestion stores or how search
filters.

## Capabilities

### New Capabilities
- `okf-frontmatter-schema`: the extended OKF frontmatter schema (fields, requiredness rules,
  versioning) and its validation, enforced both in CI and at ingestion time.

### Modified Capabilities
(none — no existing `openspec/specs/` capability covers frontmatter/knowledge-ingestion today)

## Impact

- `src/core/frontmatter.ts` — `Frontmatter` interface gains new optional fields; no change to
  `splitFrontmatter()`'s parsing behavior itself.
- `scripts/validate-kb-frontmatter.ts` — `validateFile()` gains new validation rules; `VALID_TYPES`
  and existing checks (lines 41-54) are unchanged, additive only.
- `src/core/knowledge-ingestion.ts` — `ingestKnowledgeDocument()` (currently calls `splitFrontmatter()`
  per Milestone 1) gains a validation call; an invalid document is rejected before any chunk write,
  consistent with the delete-after-parse ordering fixed in PR #110's review.
- `nlp-kb` submodule content — existing documents backfilled per the new rules' requiredness.
- `nlp-kb-README.md` — schema documentation updated.
- No MCP tool schema or REST API shape changes — this is an ingestion-time validation gate, not a new
  public contract.
