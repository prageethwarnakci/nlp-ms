## Why

The plugin's worker credential (GitHub issue #619) is limited by tool name only. Its holder can call the vector tools on any Qdrant collection, including `capabilities`, `patterns`, `policies` and `resources`, which the knowledge workers never touch (GitHub issue #644). Measured on `main` at `35ccd7ff`: with the worker token, `vector_query`, `vector_list`, `vector_update_payload`, `vector_store`, `vector_delete` and `collection_initialize` all ran against `capabilities`, and `collection_initialize` with another vector size dropped and recreated it.

## What Changes

- A call with the worker token that names a collection other than `knowledge-base` is refused with HTTP 403 before the tool runs. This covers reads as well as writes.
- The plugin logs one `plugin_collection_denied` line per refusal, with the caller class and the tool, never the collection name.
- The server token, and a plugin with authentication disabled, are unchanged.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `plugin-execute-authentication`: the worker credential is limited to the knowledge-base collection as well as to seven tools.

## Impact

- `packages/agentic-tools/src/auth.ts`, `src/server.ts`, and a new constant module shared with `src/qdrant/operations.ts`.
- No chart value, no new variable, no change to any tool schema or to what the workers send.
- Changes the security model set by `authenticate-plugin-execute-calls`, whose design lists per-collection scoping as a non-goal, so the human design gate applies.
