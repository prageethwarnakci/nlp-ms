## Structured metadata filters for knowledge-base search

PRD #108 Milestone 4: `askQueries` (the MCP tool and its `POST
/api/v1/nlp/queries` REST endpoint) and the `manageKnowledge` tool's
`search` operation now accept an optional `metadataFilter`, alongside the
existing `uriFilter`, to constrain results by the OKF fields Milestone 3
made first-class Qdrant payload keys:

- Exact-or-set match on `domain`, `scope`, `service`, `trustLevel`, and
  `lifecycleState` — e.g. `{ "domain": "network" }` or `{ "domain":
  ["network", "connectivity"] }`.
- Numeric range predicates (`gte`/`lte`/`gt`/`lt`) on any declared
  `constraints.*` field — e.g. `{ "constraints": { "availability": { "gte":
  0.99999 } } }`.
- Multiple predicates compose as AND only (no OR/NOT in this milestone). An
  unknown field or malformed value is rejected with a controlled error
  before any vector-store query is made.
- Documents with `lifecycleState: "retired"` are excluded from results by
  default; pass `lifecycleState: "retired"` explicitly to retrieve them
  anyway (e.g. for an audit tool).

**`metadataFilter` carries no trust-level authorization guarantee.** Any
caller can filter on any `trustLevel`/`scope` value today — this repo's
auth model is a single shared bearer token with no per-consumer identity or
role concept, so there is nothing yet to authorize a filter value against.
Restricting who can see which `trustLevel`/classification content is a
follow-up requiring its own identity/authorization design, not something
this milestone builds.

`resolveIntent`'s internal knowledge-base lookups are unaffected by this
change — they receive no automatic domain-derived filter in this milestone
(no reliable signal exists to derive one from before those specific
searches run); this is tracked as a distinct future improvement.
