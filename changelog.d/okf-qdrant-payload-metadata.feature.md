## OKF frontmatter fields promoted to first-class, filterable Qdrant payload keys

PRD #108 Milestone 3: `domain`, `scope`, `service`, `trustLevel`,
`lifecycleState`, and `constraints` are now stored as top-level Qdrant
payload keys on every chunk of an ingested document — siblings of the
existing `uri`/`checksum`/`chunkIndex` fields, not nested inside the
pre-existing `metadata` object (which is unchanged and still receives the
same merged `{ ...frontmatter, ...callerMetadata }` shape as before).

- `ingestKnowledgeDocument()`'s chunk-building loop
  (`src/core/knowledge-ingestion.ts`) populates these six fields from the
  document's validated `Frontmatter` only — never from caller-supplied
  `metadata` — so a caller cannot inject or override them. `trustLevel` and
  `lifecycleState` are camelCase, matching this payload's existing key
  convention, even though the frontmatter itself declares them as
  `trust-level`/`lifecycle-state`.
- A field the frontmatter did not declare (e.g. no `constraints`) is
  omitted from the payload entirely — absent, not `null`. Content with no
  frontmatter block gets none of the six fields, consistent with the OKF
  schema not applying to it.
- `domain` and `service` must be a non-empty string / non-empty array of
  non-empty strings whenever present in frontmatter, on every document type
  — `null` is treated as an explicitly-supplied invalid value (not the same
  as omitting the field) and rejected at ingestion time with a validation
  error, so a document can never get a `null` written into these indexed
  payload fields.
- `packages/agentic-tools/src/qdrant/operations.ts` gains
  `ensureOkfFieldIndexes()`, called from `initializeCollection()` alongside
  the existing `ensureTextIndex()` call (same gating, same idempotent
  "check `payload_schema`, create if absent" pattern): creates a `keyword`
  payload index on `domain`, `scope`, `service`, `trustLevel`, and
  `lifecycleState` for exact-match filtering. `constraints` gets no index
  in this milestone — it's an object field, not a closed-set string, and no
  concrete sub-field filtering need has been named yet.

**This milestone does not add a search/filter API.** `searchKnowledgeBase()`
and its callers still only support `uriFilter` — these fields are now
storable and directly queryable at the Qdrant payload/index level, but
exposing them through `manageKnowledge`/`askQueries`/`resolveIntent` as an
actual filter parameter is Milestone 4's job.
