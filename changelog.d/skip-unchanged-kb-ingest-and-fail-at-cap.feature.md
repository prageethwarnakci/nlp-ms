## A knowledge-base ingest of unchanged content writes nothing, and a uri too large to read whole is refused instead of read in part

**Unchanged content writes nothing.** Before, every ingest stored a new version of its document, even when nothing had changed. Now an ingest whose chunks match the uri's active version in full writes nothing: no embedding, no point and no lifecycle flip.

- "Match in full" covers the text and checksum, chunk count and order, caller metadata, frontmatter, the OKF fields and the embedding model.
- The answer is a success with `chunksCreated: 0`, plus two new fields, `unchanged: true` and `activeVersion`. The REST ingest answer's `data` carries the two fields as well, and the git-sync summary gains `filesUnchanged`.
- Every newly written chunk records `embeddingModel` (`<provider>/<model>/<dimensions>`). Chunks stored before this release do not have it, so the first ingest of each uri after the upgrade writes one more version, once.

**A uri too large to read whole is refused.** One read of a uri returns at most 10000 points.

- An ingest, `listVersions` or rollback whose read reaches that limit now fails with code `KNOWLEDGE_URI_READ_CAPPED` and writes nothing. Before, each acted on an arbitrary part of the uri's versions.
- A delete by uri, including git sync's delete of a file removed upstream, now reads again until every point is gone. Before, it left the points its one read had missed.
- The cutover reconciler still skips such a uri.

**A new warning.** An ingest of a uri that holds more than 5000 points logs `The uri holds many stored points: its retired versions are never removed (GitHub issue #264)`.

**What did not change.** Retired versions are still never deleted. The trigger and the default policy for deleting them are recorded in the OpenSpec change `skip-unchanged-kb-ingest-and-fail-at-cap`. The MCP input schema and the REST paths are unchanged.
