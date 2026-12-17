## Document lifecycle versioning and rollback

PRD #108 Milestone 6: re-ingesting a document no longer replaces its content
in place. `ingestKnowledgeDocument()` now reads the current active version,
writes the new content as a new version, and only retires the previous
version once every new-version chunk has been stored successfully — a
`uri` is never left with zero active chunks, even if the write fails
partway through (the partial attempt is rolled back; the previous version
is untouched).

- Every chunk gets `version` (a positive integer, starting at 1) and
  `lifecycleState` (`"active"` | `"retired"`) as first-class Qdrant payload
  fields, plus `supersedesVersion` on any version past the first. A point
  written before this milestone (no `version` field at all) is treated as
  `version: 1, lifecycleState: "active"` wherever it's read — no backfill
  migration is run.
- Chunk point IDs now incorporate the version number
  (`uuidv5(\`${uri}#v${version}#${chunkIndex}\`, ...)`), so a new version's
  writes never silently overwrite the previous version's Qdrant points in
  place before the cutover completes.
- **New `listVersions` operation**: `GET /api/v1/knowledge/versions?uri=<uri>`
  (also available as `manageKnowledge`'s `listVersions` operation) returns
  every known version of a document and its current lifecycle state.
- **New `rollback` operation**: `POST /api/v1/knowledge/rollback` (also
  available as `manageKnowledge`'s `rollback` operation) restores a specific
  prior version as the active one — no content re-supply or re-embedding
  needed, since the target version's chunks (vectors and all) are already
  stored. Rolling back to a version number that doesn't exist for the given
  `uri` returns a `404 VERSION_NOT_FOUND` error and modifies nothing.
- A genuine first ingestion still respects a frontmatter-declared
  `lifecycle-state` (e.g. ingesting a document as pre-retired archival
  content); a re-ingestion that supersedes an existing version always
  writes the new version as active, regardless of what its own frontmatter
  declares — a re-ingest is, by definition, meant to become the current
  content.

**Bug fix, closed as a side effect:** `PUT /api/v1/knowledge`'s upsert path
used to delete the existing exact-URI match *before* calling
`ingestKnowledgeDocument()` at all — outside frontmatter validation entirely
— so a re-ingest rejected for invalid frontmatter still destroyed the
previously-valid chunks (a known, tracked risk from the OKF schema extension
milestone, explicitly deferred to this one). That pre-delete is now gone:
`ingestKnowledgeDocument()` handles replacement itself via the version
cutover above, and frontmatter validation runs before that cutover ever
reads or writes anything, so a rejected re-ingest now leaves the previous
version completely untouched.

**Non-goals (this milestone):** concurrent-writer safety for two simultaneous
re-ingestions of the same `uri`; pruning old versions (every version's
chunks persist indefinitely); `deleteByUri`/`deleteAll` semantics are
unchanged (still hard deletes, unrelated to this active/retired lifecycle).
