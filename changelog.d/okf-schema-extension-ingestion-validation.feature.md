## Extended OKF frontmatter schema, enforced at ingestion time

PRD #108 Milestone 2: `Frontmatter` (`src/core/frontmatter.ts`) gains six new
fields — `scope`, `service`, `trust-level`, `lifecycle-state`, `constraints`,
`okf-version` — each with its own requiredness rule instead of "all
required":

- `scope` (`public` | `internal` | `restricted`) is **required** on every
  document, with no default — it classifies each document's intended
  access/visibility level. **Note:** this milestone only validates and
  stores `scope`; no retrieval-time enforcement exists yet. `restricted`
  does not currently restrict anything — `scope` is classification/
  validation metadata only, not an enforced access gate. Access-controlled
  retrieval based on `scope` is deferred to a later PRD #108 milestone.
- `service` (a non-empty array of non-empty strings) is **required** only
  when `type: intent-resolution-config`, naming the normalized service
  type(s) that resolution config resolves intents into. Not applicable to
  other document types. Every entry must itself be a non-empty string —
  `service: [42]` and `service: ['']` are rejected, not just an empty or
  missing array.
- `trust-level` (`authoritative` | `draft` | `deprecated`) is optional,
  defaulting to `authoritative`.
- `lifecycle-state` (`active` | `retired`) is optional, defaulting to
  `active`.
- `constraints` is an optional object of numeric sub-fields (e.g.
  `availability`, `latencyMs`); when present, each sub-field must be a
  non-negative number.
- `okf-version` is an optional `<major>.<minor>` marker (e.g. `"1.1"`),
  shape-validated only when present.

`scripts/validate-kb-frontmatter.ts`'s field-level checks (previously
type/title/description/tags/timestamp only) are extracted into a new
`validateFrontmatter(frontmatter): string[]` (now living in
`src/core/frontmatter.ts` alongside `Frontmatter`/`splitFrontmatter`, for the
same tsc `rootDir` reason those already live there), covering both the
pre-existing fields and the six new ones. `validateFile()` becomes a thin
wrapper: read file → extract frontmatter → `validateFrontmatter()` + markdown
link checks.

**Ingestion-time enforcement:** `ingestKnowledgeDocument()` now calls
`validateFrontmatter()` on the parsed frontmatter (when a frontmatter block
is present) before any chunk is written, using the same rules CI enforces.
A document that fails validation is rejected with an error naming the
invalid field(s); no chunks are written, and a previously-ingested version
at the same URI is left untouched. Content with no leading frontmatter block
is ingested as before — the OKF schema only applies to documents that
declare frontmatter.

**Non-string field values never crash validation:** a `type` value that is
valid YAML but not a string (e.g. `type: [unexpected]`, `type: {foo: bar}`)
is rejected with the normal `Invalid 'type' value` validation error, not an
uncaught `TypeError` bubbling up as a raw engine exception — same class of
fix already applied to `constraints`.

**Error messages never echo the submitted value:** every `validateFrontmatter()`
message names the offending field and its expected constraint/enum only
(e.g. `Invalid 'scope' value (must be one of: public, internal, restricted)`)
— frontmatter is user-authored content, and these messages are surfaced
verbatim in server logs and API error responses, so a value that happens to
look like a credential is never copied into either.

The existing `nlp-kb` submodule content is backfilled: every document now
declares `scope: internal`, and every `resolution-config.md` declares
`service` using the normalized service type(s) already present in that
file's `serviceTypes` mapping.

**Git-sync now rejects files with no frontmatter block at all:** CI's
`validate:kb-frontmatter` already enforces every `nlp-kb` file carries OKF
frontmatter at PR-review time, but nothing previously enforced this at
ingestion time — a frontmatter-less file reaching the synced tree (a CI
bypass, a manual repo edit) would silently be chunked and stored.
`knowledge-git-sync-worker.ts` now skips such a file, records it in the sync
summary's `errors`, and logs the rejection, instead of ingesting it.
`ingestKnowledgeDocument()`'s own behavior is unchanged — the generic
`manageKnowledge` ingest API still has no obligation to carry OKF
frontmatter, and frontmatter-less content ingested through it continues to
be chunked and stored as before.

**`okf-version` no longer accepts a numeric YAML value:** an unquoted
`okf-version: 1.1` (parsed by YAML as a number, not a string) previously
passed validation via implicit string coercion in the regex test, even
though the schema declares `okf-version` as a string. It is now rejected.

**Job-mode ingestion validates frontmatter synchronously, before the
Kubernetes Job is ever submitted:** previously, a Job-mode ingestion
rejected by frontmatter validation only exited the worker pod — the caller
would then wait out the full Job completion timeout (several minutes)
before seeing what was actually an immediate, known-at-submit-time
validation error. `manageKnowledge`'s `ingest` operation now runs the same
`splitFrontmatter()`/`validateFrontmatter()` check the direct path already
gets, and returns the validation error immediately without submitting a Job,
when the content declares frontmatter and it fails validation.
Frontmatter-less job-mode content is unaffected and still submits the Job
as before.

**Constraint key names are no longer echoed into validation errors:**
`constraints` sub-field names are themselves user-submitted YAML (not a
closed enum), so naming the offending key in
`Invalid 'constraints.<key>' value ...` could leak a sensitive string used
as a key name. The message is now the generic
`Invalid 'constraints' entry (must be a non-negative number)`, consistent
with how every other redacted check in this file already works.
