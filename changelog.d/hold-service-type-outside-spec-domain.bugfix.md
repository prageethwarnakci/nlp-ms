## resolveIntent holds an AI-path service type that is outside the domain of the specification it names (issue #430)

An AI-only result that names one catalogue row but a service type of another domain can no longer be dispatched with
`override: true`. It is now held by a new reason, and no override lifts the hold.

**Behaviour change:**

- **New non-overridable hold `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (#430).** Where an AI answer to an Intent create resolved and the
  deterministic path has no specification to compare with (an AI-only result, a domain ambiguity, a deterministic result with no
  specification: the same results `SPEC_NOT_IN_CATALOGUE` checks), and the result's top-level `specification.specId`,
  `specification.specKey` and `specification.expressionIri` ARE one catalogue row, its top-level `constraints.serviceType` must be
  a service type of a domain that holds that row. A domain is one group of the knowledge base chunks the deterministic path
  retrieved for the request (grouped by the name of each chunk's uri parent directory, as before); its service types are the
  canonical values its text declares plus its configured default service type. One domain must hold both the row and the service
  type: a service type that two domains declare, or a row that two domains hold, needs no special case, and a row of one domain
  with a service type only another declares is held. The comparison is strict (`===`: no trim, no case folding, no alias
  resolution, so an alias such as "surgical slice" is held; the prompt asks for the canonical value). A missing, empty or
  non-string service type, and a `constraints` that is not an object, differ; an empty or missing service type never reaches the
  check through the handler, because the AI path's ingress drops that answer as `INCOMPLETE_AI_RESPONSE`, as before. A result that
  differs adds one warning with the new reason `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` (`code` `VALIDATION_WARNING`, `httpStatus`
  200): "The service type this result returns does not belong to the domain of the specification it names. Dispatch is withheld.
  Re-send the request naming the specification and service type you want." It withholds dispatch, is signed into the dispatch
  verdict, and `dispatchIntent` refuses it with `HOLDS` and, with `override: true`, with `HOLD_NOT_OVERRIDABLE` (no token). Before,
  such a result was held only by overridable holds (for example `LOCATION_NOT_GROUNDED` on an AI-only create that names a
  location, or `DOMAIN_AMBIGUITY_DIVERGENCE`), so an override dispatched a specification of one domain with a service type of
  another; a result already held by a non-overridable reason was not dispatchable by override before, and now carries one more
  reason. The reason is owned by the service: an AI-written warning with it is dropped before the merge. It never sits beside
  `SPEC_NOT_IN_CATALOGUE` (it runs only when a row matched), and it may sit beside `REQUEST_BODY_INCONSISTENT`. A result the
  deterministic path also resolved with a specification (its service type is compared per field), and a read, delete or
  specification-authoring result, is not checked. `verification` is unchanged.

The warning message is fixed and carries no value from the result or the AI text; the log line names the reason, never a compared
value. The change is additive: no MCP or REST schema changes (`warnings[].reason` and the verdict's holds are plain strings), and
no schema text, prompt or token or verdict format changes.

**Known limitation:** the domains and their service types are those the deterministic path's knowledge-base search returned for
this request. When the chunk that declares a domain's service types was not among the search results, and the domain has no
default service type, a correct pair of that domain is held as well. The result is withheld and never dispatched, and the caller
re-sends the request naming the specification and service type. The grouping is the knowledge base's uri directories, so write
access to the knowledge base is write access to the pairing the hold trusts; issue #431 tracks that grouping.
