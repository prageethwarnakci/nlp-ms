## resolveIntent holds a result whose request body names another specification or service type (issue #374)

The `VERIFICATION_CONTRADICTED` hold from issue #347 compared only the top-level `specification.specId` and
`constraints.serviceType`. The request body is what the signed dispatch verdict binds and what `dispatchIntent` sends, and on
an AI-resolved path it is the AI's own JSON, with its own copies of those values. An AI answer whose top level agreed with
the deterministic reading, but whose body named another specification or service type, came back with every
`verification` field `verified`, `dispatch.ready: true` and a confirmation token.

**Behaviour changes:**

- **The request body's copies are compared too.** `verification.specification` also compares the body's
  `intentSpecification.id` with the deterministic specification id, and the body's `expression.iri` with the deterministic
  request body's `expression.iri`. `verification.serviceType` also compares the body's
  `expression.expressionValue.context.constraints.serviceType` with the deterministic service type. A field is
  `contradicted` when any copy differs. A copy that is missing, empty or not a string counts as different, as it already
  did for the top-level copy. A field the deterministic path has no value for stays `unverified`, whatever its copies.
- **Such a result is now held.** A result whose request body names another specification id, specification IRI or service
  type than the deterministic reading carries `VERIFICATION_CONTRADICTED`. Its `dispatch.ready` is `false`, it gets no
  confirmation token, and the signed verdict carries the hold. `dispatchIntent` refuses it with and without
  `override: true`. Its `verification` now reports `contradicted` where it used to report `verified`.
- **A malformed id copy is held, not an error.** The comparison reads the body defensively. Where the body's
  `intentSpecification`, `expression`, an id, the IRI or the service type is malformed (not a string, or under a value
  that is not an object), that copy counts as different, and the result is held rather than failing.
- **A body the earlier merge cannot process still fails closed.** A body whose `expression.expressionValue.context`,
  `constraints` or `constraints.location` is a primitive, such as a string or a number, can still make the location or
  preferences merge throw before the comparison runs. That result ends in `INTERNAL_ERROR` with nothing dispatched and no
  confirmation token, as before this change (tracked in #390).

`verification` keeps its shape, keys, values and presence. The warning texts, the reasons, the override rule and every MCP
and REST schema are unchanged. An AI answer whose body copies match the deterministic reading is unaffected. The prompt's
success example carries an `expressionIri` on a different host from the knowledge base's, so a live model that copies the
example's host into `expression.iri` instead of the knowledge base's is now held (tracked in #389).
