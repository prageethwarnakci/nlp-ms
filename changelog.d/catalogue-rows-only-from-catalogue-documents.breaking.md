A specification catalogue row is now read only from a knowledge base document whose name, the last `/`-separated part of its uri, is exactly `spec-identity-catalogue.md` (case included, under any directory). Before, a catalogue-shaped table line in any retrieved document counted: it could resolve a specification, pick a domain and satisfy the `SPEC_NOT_IN_CATALOGUE` check (GitHub issue #431).

**If your knowledge base keeps rows in a document of another name**, those rows are no longer read and requests for them end in `SPEC_NOT_FOUND` or a held result. Before upgrading, ingest them under a uri ending `/<domain>/spec-identity-catalogue.md` (git sync: rename the file) and delete the old uri.

This is not access control: whoever can write to the knowledge base can write a document of that name. Separating knowledge base write access from dispatch access needs per-caller identity, which does not exist yet (issue #405).
