## resolveIntent handles the body of a `replaceDraft` as a specification-draft body, not an Intent body (issue #403)

An AI answer that names `replaceDraft` (the ID-MS `PUT /intentSpecification/draft/{draftId}`) carries a specification-draft body. The
service filtered that body with the Intent field list, which dropped every key an Intent does not have, and compared it as an Intent
body, so a correct draft body was held by `REQUEST_BODY_INCONSISTENT` because it carries no Intent identity. Now the body is filtered
by the specification-draft field list, as for the creation of a specification, and the result gets no `reasoning`, no `verification`,
no `REQUEST_BODY_INCONSISTENT`, no `SPEC_NOT_IN_CATALOGUE` and no `VERIFICATION_CONTRADICTED`. An AI-chosen `replaceDraft` stays held without override whatever the deterministic classifier reads, as it was: those holds were what refused its
override, so the service now holds it itself. When the draft id in the result is not one your request typed after the word `draft` (an id typed after `intent` or `spec` is not a draft id here), the result carries
`AI_ONLY_UNCORROBORATED`, which `dispatchIntent` refuses with `HOLD_NOT_OVERRIDABLE`, and its message says the draft id came from the AI and
asks you to name the draft. A `replaceIntent` and the creation of a specification are unchanged: they stay overridable where they were, so they
differ from `replaceDraft` there. An Intent write is unchanged.
