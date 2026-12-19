## Why

A specification catalogue row is read from any retrieved knowledge base chunk, whatever document it comes from. `buildDomainContexts` groups chunks by their uri's parent directory and parses rows from each group's whole text (`src/tools/intent-resolution.ts`, `SpecCatalogueResolver.extractFromKBText` in `src/tools/service-type-registry.ts`). So a catalogue-shaped table line in an operations note, a template or a guide is a catalogue row: the deterministic path can resolve a specification from it, and `SPEC_NOT_IN_CATALOGUE` (issue #407) accepts an AI answer that names it (GitHub issue #431).

## What Changes

- A catalogue row is read only from a chunk whose uri's last `/`-separated part is exactly `spec-identity-catalogue.md`. This covers both readings of rows: the parse that resolves specifications and feeds the catalogue holds, and the query-pattern reading that picks the domain.
- **Behaviour change for a knowledge base that keeps rows elsewhere:** those rows are no longer read. Such a deployment gets `SPEC_NOT_FOUND` (or a result held by `SPEC_NOT_IN_CATALOGUE`) until the rows are in a document of that name.
- Nothing else is restricted: spec authoring templates, service types, locations and defaults are still read from every chunk.

Not in this change: authorisation of knowledge base writes, which needs per-caller identity that does not exist yet (issue #405 waits for it). The file name is chosen by whoever writes the document, so this change does not stop a caller with write access from adding a row on purpose (design, Risks).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `resolution-reasoning-summary`: which documents a catalogue row is read from.

## Impact

- `src/tools/intent-resolution.ts`, `src/tools/service-type-registry.ts`.
- No MCP or REST schema, field, status or reason code changes.
- Test fixtures: `tests/integration/tools/manage-knowledge.test.ts` ingested catalogues as `nlp-kb:<domain>/spec-identity`; the uri now ends in the catalogue's file name. The `im` knowledge base keeps its rows under `baseline/nlp-kb/<domain>/spec-identity-catalogue.md`; the example rows in its guides and templates are under `baseline/intent/`, outside the synced path.
