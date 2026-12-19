# okf-payload-metadata Specification

## Purpose

Defines how validated OKF frontmatter fields (domain, scope, service, trust-level, lifecycle-state,
constraints) become first-class, independently queryable Qdrant payload fields at ingestion time —
not just entries inside the existing opaque `metadata` object.

## Requirements

### Requirement: Ingested chunks carry OKF fields as first-class payload keys
When a document has validated frontmatter, every chunk's Qdrant payload SHALL include `domain`,
`scope`, `service`, `trustLevel`, `lifecycleState`, and `constraints` as top-level fields (not nested
inside `metadata`), populated from that document's validated `Frontmatter`. A field the frontmatter
did not declare (and that has no default per Milestone 2's rules) SHALL be absent from the payload,
not present with a `null`/empty value.

#### Scenario: A document with full OKF frontmatter gets first-class payload fields
- **WHEN** a document with `domain: surgical-slice`, `scope: internal`, `service:
  [surgical-connectivity]`, `trust-level: authoritative`, `lifecycle-state: active`, and `constraints:
  { availability: 0.99999 }` is ingested
- **THEN** every chunk's payload directly (not inside `metadata`) has `domain: "surgical-slice"`,
  `scope: "internal"`, `service: ["surgical-connectivity"]`, `trustLevel: "authoritative"`,
  `lifecycleState: "active"`, `constraints: { availability: 0.99999 }`

#### Scenario: A field the frontmatter omits (with no default) is absent, not null
- **WHEN** a document's frontmatter has no `constraints` field
- **THEN** the resulting chunk payloads have no `constraints` key at all

### Requirement: Generic frontmatter-less content gets no OKF payload fields
Content with no frontmatter block (per the existing Milestone 2 schema-boundary spec) SHALL NOT
receive any of the new top-level OKF fields — this schema does not apply to it.

#### Scenario: Frontmatter-less content's payload has no OKF fields
- **WHEN** content with no leading frontmatter block is ingested
- **THEN** the resulting chunk payloads have none of `domain`/`scope`/`service`/`trustLevel`/
  `lifecycleState`/`constraints`

### Requirement: The existing merged metadata object is unaffected
The pre-existing `metadata: { ...(frontmatter || {}), ...(metadata || {}) }` payload field's shape
and precedence rules (caller-supplied metadata wins on key collision) SHALL remain exactly as they
were before this change — this change is additive only.

#### Scenario: metadata object is unchanged for a document with frontmatter
- **WHEN** a document with frontmatter and caller-supplied metadata is ingested (same inputs as an
  existing pre-this-change test case)
- **THEN** the resulting `payload.metadata` object is byte-for-byte identical to what it would have
  been before this change

### Requirement: Domain/scope/service/trust-level/lifecycle-state are Qdrant-indexed for exact-match filtering
The Qdrant collection SHALL have a keyword payload index on `domain`, `scope`, `service`,
`trustLevel`, and `lifecycleState`, created idempotently alongside collection initialization (mirroring
the existing `searchText` index).

#### Scenario: Indexes exist after collection initialization
- **WHEN** the knowledge-base collection is initialized (fresh or pre-existing)
- **THEN** querying the collection's payload schema shows a keyword index on each of `domain`,
  `scope`, `service`, `trustLevel`, `lifecycleState`

#### Scenario: Re-initializing an already-indexed collection is a no-op
- **WHEN** collection initialization runs again against a collection that already has these indexes
- **THEN** no error occurs and no duplicate index-creation call is made
