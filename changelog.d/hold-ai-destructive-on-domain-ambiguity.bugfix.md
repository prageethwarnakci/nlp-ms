## resolveIntent holds an AI-chosen destructive operation on a domain-ambiguity result without override (issue #408)

A destructive operation that only the AI chose, on a request the deterministic path found ambiguous between services, can no
longer be dispatched with `override: true`. The maintainer decided on #408 that such a result is refused; a create or a read on the
same kind of result stays overridable.

**Behaviour change:**

- **The hold.** When the deterministic path flags a domain ambiguity, the AI path resolves confidently, and the operation the result
  returns is destructive by the operation catalogue's class (`deleteIntent`, `retireSpecification`, `deleteDraft`, and any operation the
  catalogue marks destructive; never the `operationClass` label the AI wrote), the result now carries `AI_ONLY_UNCORROBORATED` beside
  `DOMAIN_AMBIGUITY_DIVERGENCE`, unless the deterministic classification names the same operation and every id the result carries.
  A verbless request that names two services ("surgical slice with load balancing in Sydney") classifies as `unknown`, so an AI answer
  of `deleteIntent <id>` on it is held. The warning is the existing `AI_ONLY_UNCORROBORATED`; on a domain ambiguity its message names the competing services and says what to send (see the fragment of issue #471). It is signed into the dispatch verdict as a hold that refuses override, so
  `dispatchIntent` refuses the result with `HOLDS` and, with `override: true`, with `HOLD_NOT_OVERRIDABLE`, issues no confirmation
  token and sends no request. Before, the result carried only the overridable `DOMAIN_AMBIGUITY_DIVERGENCE`, and `override: true` plus
  confirmation sent the AI-chosen DELETE. A caller that overrode such a result now gets the refusal and has to re-send the request
  with an explicit operation and id.
- **Unchanged.** A create or a read on a domain-ambiguity result keeps `DOMAIN_AMBIGUITY_DIVERGENCE`,
  overridable (a conditional operation too, unless the AI invented its id: issue #471). A destructive operation the deterministic classification does corroborate, a domain ambiguity the AI flagged while the
  deterministic path resolved, and the both-resolved merge's `OPERATION_DIVERGENCE` against a deterministic operation of `unknown`
  are unchanged.

No MCP tool schema, REST path or response shape changes: `AI_ONLY_UNCORROBORATED` is an existing reason, and `warnings[].reason` and the
verdict's holds are plain strings. A destructive AI operation against a concrete, different deterministic operation on a domain ambiguity
now names `AI_ONLY_UNCORROBORATED` as well as `OPERATION_DIVERGENCE` in the verdict's `noOverride`; it was refused before and still is.
