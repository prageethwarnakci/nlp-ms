## MODIFIED Requirements

### Requirement: One rule decides whether a hold's text offers override and whether dispatchIntent accepts it
Every reason a result is withheld SHALL be one hold code, and one rule SHALL say whether that hold allows `override:true`.
The rule SHALL be the one that decides whether a gating warning's closing sentence offers `override:true`, so that the text
and the check cannot disagree.

Override SHALL be allowed only for:
- `LOCATION_NOT_GROUNDED`, `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `PREFERENCE_DIVERGENCE` and
  `DOMAIN_AMBIGUITY_DIVERGENCE`;
- `OPERATION_DIVERGENCE` when the deterministic operation was missing or `unknown`;
- `OPERATION_INFERRED`, an operation whose `reason` is not `defined`.

Override SHALL be refused for:
- `AI_ONLY_UNCORROBORATED`;
- `OPERATION_DIVERGENCE` against a concrete deterministic operation. This covers the merge's when both paths resolve, and the one
  a contradicted operation adds when only the AI path resolved or the deterministic path flagged a domain ambiguity;
- `VERIFICATION_CONTRADICTED`, a specification or service type the deterministic reading contradicts;
- `REQUEST_BODY_INCONSISTENT`, a request body that does not carry the specification or service type its own result returns,
  where the deterministic reading has no value;
- `SPEC_NOT_IN_CATALOGUE`, a specification whose id, key and IRI the result returns but that do not together match one entry of
  the specification catalogue, where the deterministic reading has no specification;
- `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, a service type the result returns that does not belong to the domain of the catalogue
  entry its specification names, where the deterministic reading has no specification;
- `RESULT_UNRESOLVED` and `REFINEMENT_NEEDED`;
- `RESULT_AMBIGUOUS`, an ambiguous result without `DOMAIN_AMBIGUITY_DIVERGENCE`;
- `OPERATION_MISSING`, `OPERATION_AMBIGUOUS`, `OPERATION_UNDETERMINED`, `OPERATION_NOT_CATALOGUED`, `OPERATION_OUT_OF_SCOPE`,
  `OPERATION_NOT_DISPATCHABLE` and `OPERATION_CLASS_MISMATCH`;
- `TARGET_ID_REQUIRED` and `INVALID_TARGET_ID`;
- `DISPATCH_WITHHELD`, a not-ready result for which no other hold applies.

A result's override is accepted only when every one of its holds allows it. A refused override SHALL return
`status: "rejected"`, `error.code: "OVERRIDE_NOT_ALLOWED"` and `reason: "HOLD_NOT_OVERRIDABLE"`, with a message that names the
refusing holds. The interpreted-query guidance that offers "dispatch with override:true" SHALL be written only for a result
whose holds all allow an override.

#### Scenario: An AI-only hold cannot be overridden
- **WHEN** a result held with `AI_ONLY_UNCORROBORATED` is dispatched with `override: true`, then with any token
- **THEN** both calls are refused with `OVERRIDE_NOT_ALLOWED`, no token is issued and nothing is sent

#### Scenario: A concrete operation divergence cannot be overridden
- **WHEN** the deterministic path classified `createIntent` and the AI's operation was kept with `OPERATION_DIVERGENCE`
- **THEN** the warning ends with the re-send sentence and an override is refused

#### Scenario: A contradicted operation on an AI-only result cannot be overridden
- **WHEN** the AI path alone resolved a write whose operation differs from the concrete operation the deterministic classifier
  found, the result is otherwise held only by holds that allow an override, and it is dispatched with `override: true`
- **THEN** the call is refused with `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming `OPERATION_DIVERGENCE`, the
  message closes with the instruction to re-send with an explicit operation, no token is issued and nothing is sent

#### Scenario: A contradicted specification or service type cannot be overridden
- **WHEN** a result held with `VERIFICATION_CONTRADICTED` is dispatched without `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `VERIFICATION_CONTRADICTED`, the second with
  `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it, no token is issued and nothing is sent

#### Scenario: A request body inconsistent with its own result cannot be overridden
- **WHEN** a result held with `REQUEST_BODY_INCONSISTENT` is dispatched without `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `REQUEST_BODY_INCONSISTENT`, the second with
  `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it and closing with the instruction to re-send naming the
  specification and service type, no token is issued and nothing is sent

#### Scenario: A specification outside the catalogue cannot be overridden
- **WHEN** a result held with `SPEC_NOT_IN_CATALOGUE`, whose other holds all allow an override, is dispatched without
  `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `SPEC_NOT_IN_CATALOGUE`, the second with
  `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it and closing with the instruction to re-send naming the
  specification and service type, no token is issued and nothing is sent

#### Scenario: A service type outside its specification's domain cannot be overridden
- **WHEN** a result held with `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, whose other holds all allow an override (an ungrounded
  location, for example), is dispatched without `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, the second
  with `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it and closing with the instruction to re-send naming
  the specification and service type, no token is issued and nothing is sent

#### Scenario: An operation divergence against no deterministic operation can be overridden
- **WHEN** the deterministic operation was `unknown` and the AI's was kept with `OPERATION_DIVERGENCE`
- **THEN** the warning offers `override:true` and an override is accepted

#### Scenario: An ungrounded location can be overridden
- **WHEN** a create is withheld only by `LOCATION_NOT_GROUNDED` and is dispatched with `override: true`, then with the returned
  token
- **THEN** the first call returns `needs_confirmation` with a token, and the second dispatches

#### Scenario: An inferred operation can be overridden
- **WHEN** `submit surgical slice in Sydney` resolves to an inferred `createIntent` and is dispatched with `override: true`
- **THEN** the call returns `needs_confirmation` with a token

#### Scenario: An unresolved result cannot be overridden
- **WHEN** a result with `resolved: false` and an operation confidence above 0 is dispatched with `override: true`
- **THEN** the call is refused with `OVERRIDE_NOT_ALLOWED` naming `RESULT_UNRESOLVED`

#### Scenario: Every gating reason, text and check together
- **WHEN** each gating reason is produced through `resolveIntent`
- **THEN** its warning offers `override:true` exactly when `dispatchIntent` accepts an override for that result
