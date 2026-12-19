# knowledge-write-authorization Specification

## Purpose
Who may change the knowledge base, which holds the specification catalogue that dispatch trusts, in per-caller mode
(capability `caller-authentication`). Reading it needs no role (GitHub issue #431).

## Requirements

### Requirement: Changing the knowledge base needs the `knowledge-writer` role
In per-caller mode the server SHALL refuse, to a caller without the role `knowledge-writer`, the MCP `manageKnowledge` operations `ingest`, `deleteByUri`, `deleteAll` and `rollback`, and the REST routes `POST`, `PUT` and `DELETE /api/v1/knowledge`, `DELETE /api/v1/knowledge/source/{sourceIdentifier}`, `POST /api/v1/knowledge/rollback` and `POST /api/v1/knowledge/source/{sourceIdentifier}/reingest`. A refused call SHALL do no chunking, embedding, storing or deleting, and SHALL submit no Job. An accepted change SHALL be logged with the caller.

#### Scenario: A caller who may dispatch may not edit the catalogue
- **WHEN** a caller without `knowledge-writer` ingests a document whose uri ends in `spec-identity-catalogue.md`
- **THEN** the call is refused and the knowledge base is unchanged, and the same caller can still dispatch

#### Scenario: Each way of changing it, over both protocols
- **WHEN** a caller without the role uses each operation and route listed above
- **THEN** each is refused

#### Scenario: A writer
- **WHEN** a caller with the role ingests a document
- **THEN** it is ingested as before

### Requirement: Reading the knowledge base needs no role
`search`, `listVersions`, `askQueries`, the `GET` knowledge routes and `POST /api/v1/nlp/queries` SHALL be open to every authenticated caller. The KB sync, KB reconcile and ingest workers, which call the plugin and not the server, SHALL be unaffected.

#### Scenario: A search with no role
- **WHEN** a caller with no role searches the knowledge base
- **THEN** the results are returned as before
