## Context

`isToolPermitted` (`packages/agentic-tools/src/auth.ts`) decides a worker call from the tool name alone, and every vector tool takes the collection from its `collection` argument (`packages/agentic-tools/src/tools/vector.ts`).

**What the workers call.** Traced in the code and then recorded from a run of the three worker entry points, with the worker token, through a recording proxy in front of the plugin started from source, with a real Qdrant 1.15.5 and stub embeddings:

| Workload | Calls | Collection |
|---|---|---|
| ingest Job (new, changed, failed store) | `describe`, `knowledge_chunk`, `vector_query`, `collection_initialize`, `vector_store`, `vector_update_payload` (cutover), `vector_delete` (rollback) | `knowledge-base` |
| KB sync CronJob and hook Job | the ingest's calls, `vector_list`, `vector_delete` (a removed file) | `knowledge-base` |
| KB reconcile CronJob | `describe`, `vector_query`, `vector_update_payload` | `knowledge-base` |

The name is a constant in the server (`KNOWLEDGE_COLLECTION`, `src/core/knowledge-ingestion.ts`) and in the plugin (`src/qdrant/operations.ts`); no configuration sets it.

## Goals / Non-Goals

**Goals:** a holder of the worker token cannot read or change any collection except the knowledge base.

**Non-Goals:** narrowing what the worker token may do inside the knowledge base (see Risks); per-workload tokens; limiting the server token; Qdrant-side access control.

## Decisions

### D1. A constant in the plugin, not configuration

The allowed name is `knowledge-base`, a constant that `auth.ts` and `operations.ts` both import. The issue suggests "the knowledge collection name from the plugin's own config", but the plugin has no such setting, and adding one would let a value change widen the credential. This follows D1 of `authenticate-plugin-execute-calls`: the worker's reach is code.

A test in the server's own suite runs the ingest, sync and reconcile code against the plugin's real permission functions, so a new collection or tool in a worker path fails there and not as a 403 in a cluster.

### D2. Every worker tool is scoped unless it is named as taking no collection

The rule covers reads (`vector_query`, `vector_list`) too: no worker reads another collection, and those reads would expose what the other features store. Deny by default: every tool in the worker list requires `args.collection` to be exactly `knowledge-base` (a string, no trimming or case folding), except `knowledge_chunk`, which takes none. A tool added to the worker list is therefore scoped until someone says it takes no collection. A missing or non-string `collection` is refused.

### D3. Decided in the request handler, on the object the tool receives

The check follows the tool check and precedes the tool lookup, and reads the same parsed `args` object that the handler gets, so the two cannot disagree (a duplicated JSON key resolves once). The answer is the existing 403 `{"error":"Forbidden"}`. The log line is `plugin_collection_denied` with the caller class and the tool; the collection is caller-chosen text and is not logged.

## Risks / Trade-offs

- [A worker token still reaches all of the knowledge base] → it can list, delete and overwrite every chunk, and `collection_initialize` with another vector size drops and recreates the collection. The workers need these calls (the ingest relies on the recreation when the embedding model changes), so narrowing them is a separate decision.
- [A custom caller that used the worker token on another collection gets 403] → no shipped workload does; use the server token.
- [A worker path that starts using another collection gets 403] → the contract test of D1 fails first.

## Migration Plan

None. No value, variable or stored data changes, and the workers already send `knowledge-base`, so old and new servers and plugins work together. Rollback is reverting the change.

## Open Questions

For the human design gate: whether to take this scope (recommended), scope only the writing tools, make the list configurable, or leave the credential as it is.
