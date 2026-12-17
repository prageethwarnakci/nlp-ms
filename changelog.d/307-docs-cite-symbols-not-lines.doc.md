## Docs Cite Code by Name, Not by Line Number

The docs that cited code by line number (mainly `docs/analysis/intent-resolution-pipeline.md`, about 190 citations, plus eight other docs) now name the function, constant, type, YAML key, script step or prompt section instead, because the line numbers had drifted and pointed at unrelated code. Every cited claim was re-checked against the code, and the ones that no longer held were corrected:

- When the AI and deterministic paths agree on the operation, the merge takes the deterministic path's whole `operation` object, not only its confidence and reason.
- The `TARGET_ID_REQUIRED` renegotiation takes the operation's scope and class from the catalogue, not from the result's labels, so it is no longer listed as an open gap of the fail-closed gate.
- Nothing bounds the size of a `resolveIntent` request body: `src/interfaces/mcp.ts` maps a too-large body to a 413, but no route sets the limit that would raise it.
- The knowledge search accepts `query` as an alias for `q` (added 2026-07-28).
- The dispatch base URLs do not keep `dispatch.ready` false when unset. Only the `/intentManagement/v5/*` proxy routes refuse, with 503.
- The audit row's `target_id` and `request_path` are cut to their first 128 and 1280 characters, not stored whole.
- The release workflow's `Publish to npm` step publishes nothing since #99, because the package is private.
- Smaller corrections: where the `limit` and `query` checks of the knowledge ask live, how ids are recognised, the per-field location fallback, and stale file paths.

A new unit test, `tests/unit/docs/doc-code-paths.test.ts`, fails when a doc under `docs/` names a `src/` or `tests/` file that does not exist, whether written from the repository root or as a relative link. `docs/CHANGELOG.md` is exempt, as a record of past states. Documentation and a test only; no code or API change.
