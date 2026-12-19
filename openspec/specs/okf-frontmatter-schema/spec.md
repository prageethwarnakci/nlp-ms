# okf-frontmatter-schema Specification

## Purpose

Defines the extended OKF frontmatter field set (`scope`, `service`, `trust-level`, `lifecycle-state`,
declared numeric constraints, `okf-version`) that `nlp-kb` documents must satisfy, and how that
schema is validated both in CI and at knowledge-ingestion time.

## Requirements

### Requirement: Every document declares an access scope
Every `nlp-kb` document's frontmatter SHALL declare a `scope` field with one of the values `public`,
`internal`, or `restricted`. There is no default value — a document missing `scope` SHALL fail
validation.

#### Scenario: Document missing scope is rejected
- **WHEN** a document's frontmatter has no `scope` field
- **THEN** validation reports an error identifying the missing field, and the document is rejected

#### Scenario: Document with a valid scope passes
- **WHEN** a document's frontmatter declares `scope: internal`
- **THEN** validation does not report a scope-related error

#### Scenario: Document with an unrecognized scope value is rejected
- **WHEN** a document's frontmatter declares `scope: secret` (not one of `public`/`internal`/`restricted`)
- **THEN** validation reports an error naming the `scope` field and its allowed values, without
  echoing the submitted value (frontmatter content is user-authored and validation errors may reach
  logs/API responses — see the `validateFrontmatter()` doc comment in `src/core/frontmatter.ts`)

### Requirement: Resolution-config documents declare their service type(s)
A document whose `type` is `intent-resolution-config` SHALL declare a non-empty `service` array in
its frontmatter, naming the normalized service type(s) it resolves intents into. Documents of any
other `type` are not required to declare `service`.

#### Scenario: Resolution-config missing service is rejected
- **WHEN** a document has `type: intent-resolution-config` and no `service` field
- **THEN** validation reports an error identifying the missing field

#### Scenario: Resolution-config with service passes
- **WHEN** a document has `type: intent-resolution-config` and `service: [surgical-connectivity]`
- **THEN** validation does not report a service-related error

#### Scenario: Non-resolution-config document without service is accepted
- **WHEN** a document has `type: location-registry` and no `service` field
- **THEN** validation does not report a service-related error

### Requirement: Trust level defaults to authoritative when absent
A document's effective trust level SHALL be `authoritative` when its frontmatter has no `trust-level`
field. When present, `trust-level` SHALL be one of `authoritative`, `draft`, or `deprecated`.

#### Scenario: Document without trust-level is treated as authoritative
- **WHEN** a document's frontmatter has no `trust-level` field
- **THEN** its effective trust level is `authoritative`

#### Scenario: Document with an explicit trust-level is honored
- **WHEN** a document's frontmatter declares `trust-level: draft`
- **THEN** its effective trust level is `draft`

#### Scenario: Document with an invalid trust-level is rejected
- **WHEN** a document's frontmatter declares `trust-level: experimental`
- **THEN** validation reports an error naming the `trust-level` field and its allowed values, without
  echoing the submitted value (same redaction policy as `scope`, above)

### Requirement: Lifecycle state defaults to active when absent
A document's effective lifecycle state SHALL be `active` when its frontmatter has no
`lifecycle-state` field. When present, `lifecycle-state` SHALL be one of `active` or `retired`.

#### Scenario: Document without lifecycle-state is treated as active
- **WHEN** a document's frontmatter has no `lifecycle-state` field
- **THEN** its effective lifecycle state is `active`

#### Scenario: Document with an invalid lifecycle-state is rejected
- **WHEN** a document's frontmatter declares `lifecycle-state: archived`
- **THEN** validation reports an error naming the `lifecycle-state` field and its allowed values,
  without echoing the submitted value (same redaction policy as `scope`, above)

### Requirement: Numeric constraints are optional and type-checked when present
A document's frontmatter MAY declare a `constraints` object with numeric sub-fields (e.g.
`availability`, `latencyMs`). No sub-field is required. When a sub-field is present, its value SHALL
be a non-negative number.

#### Scenario: Document with no constraints is accepted
- **WHEN** a document's frontmatter has no `constraints` field
- **THEN** validation does not report a constraints-related error

#### Scenario: Document with a valid numeric constraint is accepted
- **WHEN** a document's frontmatter declares `constraints: { availability: 0.99999 }`
- **THEN** validation does not report a constraints-related error

#### Scenario: Document with a non-numeric or negative constraint is rejected
- **WHEN** a document's frontmatter declares `constraints: { availability: "high" }` or
  `constraints: { latencyMs: -5 }`
- **THEN** validation reports a generic `constraints`-related error, without naming which sub-field or
  echoing its submitted key/value (the sub-field name is itself user-submitted content — same
  redaction policy as `scope`, above)

### Requirement: Schema version marker is shape-validated when present
A document's frontmatter MAY declare an `okf-version` field matching `<major>.<minor>` (e.g.
`"1.1"`). A document with no `okf-version` is treated as the pre-existing baseline schema version.
A malformed `okf-version` value SHALL be rejected.

#### Scenario: Document without okf-version is accepted
- **WHEN** a document's frontmatter has no `okf-version` field
- **THEN** validation does not report an okf-version-related error

#### Scenario: Document with a malformed okf-version is rejected
- **WHEN** a document's frontmatter declares `okf-version: v1`
- **THEN** validation reports an error naming the `okf-version` field and its expected format, without
  echoing the submitted value (same redaction policy as `scope`, above)

### Requirement: Frontmatter validation runs at ingestion time, not only in CI
Knowledge ingestion SHALL run the same frontmatter validation rules enforced in CI before storing any
chunk for a document. A document that fails validation SHALL NOT have any of its chunks written.

**Scope note**: this requirement covers `ingestKnowledgeDocument()`'s own behavior — it validates
before it performs its own delete-then-write for a URI (Milestone 1). It does **not** cover full
atomic-cutover semantics across every caller of ingestion (e.g. the REST `PUT` upsert handler in
`src/interfaces/rest-api.ts`, which deletes a URI's existing chunks as a separate step *before*
calling `ingestKnowledgeDocument()` at all, so an invalid re-ingest through that path can still lose
the previously-valid content even though no *new* invalid chunk is ever written). That's the same
atomic-cutover gap PRD #108's Migration & Rollback section already flags as unresolved pending the
"Document lifecycle/versioning" milestone's design — this change does not attempt to close it.

#### Scenario: Valid document is ingested
- **WHEN** a document with fully valid frontmatter is submitted for ingestion
- **THEN** its chunks are written to the knowledge base

#### Scenario: Invalid document's own content is never written
- **WHEN** a document with an invalid `scope` value is submitted for ingestion
- **THEN** ingestion fails with a validation error, and no chunk of the invalid document's content is
  written to the knowledge base

#### Scenario: Invalid document rejected via ingestKnowledgeDocument directly leaves prior chunks intact
- **WHEN** `ingestKnowledgeDocument()` is called directly (not through the REST `PUT` upsert path) with
  an invalid `scope` value, for a URI that already has previously ingested, valid chunks
- **THEN** ingestion fails with a validation error, no new chunks are written, and the URI's
  previously ingested chunks remain unchanged (per Milestone 1's validate-before-delete fix within
  this function)

### Requirement: Content with no frontmatter block is out of this schema's scope, not silently non-compliant

`ingestKnowledgeDocument()` and the generic knowledge-ingestion API (`manageKnowledge` MCP tool, REST
`POST`/`PUT /api/v1/knowledge`) SHALL accept content with **no leading frontmatter block at all** — this is
pre-existing, deliberately-tested Milestone 1 behavior (arbitrary non-`nlp-kb` knowledge, e.g. a
pasted document with no OKF metadata, is a legitimate, unrelated use case this schema does not govern
at all — there is no "missing frontmatter" to validate against a schema the document never claimed to
follow). This is **not** a gap in "every document declares scope" (the requirement above): that
requirement, and this whole capability, apply to documents that carry (or are supposed to carry, per
PRD #43's OKF convention) frontmatter — not to every possible byte string ever passed to the ingestion
API.

The one place this distinction is load-bearing is the `nlp-kb` git-sync path
(`src/jobs/knowledge-git-sync-worker.ts`), where every synced file **is** supposed to have frontmatter
(CI's `validate:kb-frontmatter` already enforces "Missing frontmatter" as an error there) — a
frontmatter-less file reaching that path is a real compliance gap (CI bypass, manual repo edit, etc.),
not a legitimate no-schema document. The git-sync worker therefore checks for a frontmatter block's
presence itself, before ever calling `ingestKnowledgeDocument()`, and skips (with a logged error) any
file that has none — `ingestKnowledgeDocument()` and the generic ingestion API are correctly left
unchanged, since they serve a broader, intentionally schema-agnostic contract that predates and sits
outside PRD #108 entirely.

#### Scenario: Generic ingestion of content with no frontmatter is accepted unchanged
- **WHEN** content with no leading frontmatter block is submitted via `ingestKnowledgeDocument()` or
  the `manageKnowledge` ingest tool (not via the `nlp-kb` git-sync path)
- **THEN** the content is chunked and stored as-is; no OKF schema validation is applied or expected

#### Scenario: A git-synced nlp-kb file with no frontmatter block is skipped, not silently ingested
- **WHEN** the `nlp-kb` git-sync worker encounters a file with no leading frontmatter block
- **THEN** the file is skipped (recorded as a failure in the sync summary, logged), and
  `ingestKnowledgeDocument()` is never called for it
