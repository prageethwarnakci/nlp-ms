## Re-ingesting an unchanged pre-retired document no longer writes a new version every time

A document whose frontmatter declares `lifecycle-state: retired` (archival or historical content) is stored as retired. Its uri has no active version, so the unchanged-ingest check from the previous release never applied to it. Every ingest, including every git-sync run, wrote another full retired copy of the same document, and retired versions are never deleted (GitHub issue #346).

- When no version of a uri is active, an ingest now compares the document with the uri's highest version, using the same comparison as for an active version. If they match, it writes nothing.
- The answer is a success with `chunksCreated: 0`, `unchanged: true` and a new field, `retiredVersion`, which is the retired version that holds the document. It never carries `activeVersion`, because no version is active. The REST ingest answer's `data` carries the same fields, and git sync counts the file in `filesUnchanged`.
- A changed pre-retired document still writes a new version, retired as it declares.
- A document that would be written active (one that does not declare `lifecycle-state: retired`) is never reported unchanged against a retired copy of itself.

**What did not change.** Ingests of active documents behave as before. The MCP input schema and the REST paths are unchanged.
