## resolveIntent holds an AI-path specification that is not one catalogue row (issue #407)

An AI-only result whose specification is not one entry of the specification catalogue can no longer be dispatched with
`override: true`. It is now held by a new reason, and no override lifts the hold.

**Behaviour change:**

- **New non-overridable hold `SPEC_NOT_IN_CATALOGUE` (#407).** Where an AI answer to an Intent create resolved and the
  deterministic path has no specification to compare with (an AI-only result, a domain ambiguity, a deterministic result with no
  specification), the result's top-level `specification.specId`, `specification.specKey` and `specification.expressionIri` must
  be the `specId`, `specKey` and IRI of one and the same catalogue row. The comparison is strict (`===`: no trim, no case folding). A
  missing, empty or non-string `specKey` or IRI, and a truthy `specId` that is not a string (a number, `true`, an array, an object), differ; so does a
  triple whose three values come from different rows. A missing or empty (any falsy) `specId`, and a `specification` that is not an
  object, never reach this check: the AI path's ingress drops that answer as `INCOMPLETE_AI_RESPONSE`, as before. An empty or
  absent catalogue holds the result. A result that differs adds one warning with the new reason
  `SPEC_NOT_IN_CATALOGUE` (`code` `VALIDATION_WARNING`, `httpStatus` 200): "The specification this result returns does not match
  one entry of the specification catalogue. Dispatch is withheld. Re-send the request naming the specification and service type
  you want." It withholds dispatch, is signed into the dispatch verdict, and `dispatchIntent` refuses it with `HOLDS` and, with
  `override: true`, with `HOLD_NOT_OVERRIDABLE`. Before, such a result was held only by overridable holds (for example
  `LOCATION_NOT_GROUNDED` on an AI-only create that names a location, or `DOMAIN_AMBIGUITY_DIVERGENCE`), so an override
  dispatched an invented or mismatched specification; a result already held by a non-overridable reason
  (`AI_ONLY_UNCORROBORATED`, an `OPERATION_DIVERGENCE` against a concrete operation) was not dispatchable by override before, and
  now carries one more reason. The reason is owned by the service: an AI-written warning with it is dropped before the merge.
  A result the deterministic path also resolved with a specification, and a read, delete or specification-authoring result, is
  not checked. `verification` is unchanged.

The warning message is fixed and carries no value from the result or the AI text; the log line names the reason, never a compared
value. The change is additive: no MCP or REST schema changes (`warnings[].reason` and the verdict's holds are plain strings), and
no schema text, prompt or token or verdict format changes.

**Known limitation:** the catalogue rows are those the deterministic path's knowledge-base search returned for this request. When
the catalogue chunk that holds the correct specification was not among the search results, the AI's correct triple is held as
well. The result is withheld and never dispatched, and the caller re-sends the request naming the specification and service type.
The rows are whatever specification entries the knowledge base text retrieved for the request holds (any retrieved chunk, under
any directory), so write access to the knowledge base is write access to the catalogue the hold trusts; a follow-up issue (#431) tracks that.
