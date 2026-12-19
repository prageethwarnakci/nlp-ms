## resolveIntent closes three gaps in the contradicted-reading hold (issues #378, #388, #391)

Three results that `override: true` could still dispatch, or that came back dispatch-ready, against the service's own evidence are
now held, and no override lifts the hold.

**Behaviour changes:**

- **A contradicted operation refuses override on AI-only and domain-ambiguity results (#378).** When only the AI path resolved, or
  the deterministic path flagged a domain ambiguity, and the deterministic classifier read a concrete operation other than the
  one the result returns, the result now carries an `OPERATION_DIVERGENCE` that refuses override. Its message is "The
  deterministic reading of the query contradicts the operation this result returns. Dispatch is withheld. Re-send the request
  with an explicit operation and, for an existing resource, its id." Before, such a result was held only by an overridable hold
  (`LOCATION_NOT_GROUNDED`, `DOMAIN_AMBIGUITY_DIVERGENCE`) or by `AI_ONLY_UNCORROBORATED`, and carried the non-gating
  `VERIFICATION_CONTRADICTED_ADVISORY`. The rule needs no `reasoning` block, so it also covers read, destructive and
  specification-authoring operations. A deterministic operation of `unknown` adds nothing, and the merge's own
  `OPERATION_DIVERGENCE` (both paths resolved) is not repeated. `VERIFICATION_CONTRADICTED_ADVISORY` now names only the location.
- **New non-overridable hold `REQUEST_BODY_INCONSISTENT` (#388).** Where the deterministic path has no specification or service
  type to compare with (an AI-only result, a domain ambiguity, a deterministic result with no specification), the request body
  is compared with the result's own top level: `intentSpecification.id` with `specification.specId`,
  `intentSpecification.specKey` with `specification.specKey`, `expression.iri` with `specification.expressionIri`, and the body's
  context `constraints.serviceType` with `constraints.serviceType`. A pair agrees only when both copies are the same non-empty
  string. A field that disagrees adds one warning with the new reason `REQUEST_BODY_INCONSISTENT` (`code` `VALIDATION_WARNING`,
  `httpStatus` 200): "The request body this result would dispatch does not carry the specification this result returns.
  Dispatch is withheld. Re-send the request naming the specification and service type you want." It withholds dispatch, is
  signed into the dispatch verdict, and `dispatchIntent` refuses it with `HOLDS` and, with `override: true`, with
  `HOLD_NOT_OVERRIDABLE`. `verification` is unchanged: the field stays `unverified`. The reason is owned by the service: an
  AI-written warning with it is dropped before the merge.
- **`specKey` is compared strictly (#391).** Where the deterministic request body carries an `intentSpecification.specKey`, the
  returned `specification.specKey` and `requestBody.intentSpecification.specKey` are compared with it as part of the
  specification. A missing, empty, non-string or different copy makes the specification `contradicted` and adds
  `VERIFICATION_CONTRADICTED`, as a different specification id or IRI already does.

The log line for these warnings names the reasons, the verification states and the inconsistent field names, never a compared
value. The prompt's verbatim-copy rule now names the `specKey` too. No MCP or REST schema changes: `warnings[].reason` and the
verdict's holds are plain strings.
