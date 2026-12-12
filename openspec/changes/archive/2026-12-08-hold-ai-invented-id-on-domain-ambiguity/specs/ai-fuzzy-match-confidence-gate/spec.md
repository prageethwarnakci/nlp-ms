## MODIFIED Requirements

### Requirement: A write resolved by the AI path alone stays dispatch-gated, and its AI-only hold cannot be overridden
A result that resolves on the AI path alone, because the deterministic path did
not resolve it, SHALL NOT be dispatch-ready and SHALL NOT carry a confirmation
token, regardless of any field the AI supplied in its own output (including the
location, the location grounding status, the entity confidences and the operation
class). Whether a caller MAY still dispatch it by passing `override:true` depends on
its holds (`dispatch-confirmation-gate`, requirement "One rule decides whether a
hold's text offers override and whether dispatchIntent accepts it"): an AI-only
result held only by `LOCATION_NOT_GROUNDED` can be overridden, and one held by
`AI_ONLY_UNCORROBORATED` cannot. The only
exemption is a read or destructive operation that the deterministic
classification of the request corroborates. A result is exempt only when every
one of the following holds, where every class is the operation catalogue's safety
class of the named operation and never a class label that the result carries:
its operation and the deterministic classification's operation are both in the
operation catalogue with a safety class of `read` or `destructive`; the two
operation names are equal; the `operationClass` label each carries equals the
catalogue class of its operation (a label that the catalogue does not confirm is
not trusted); and every target id the result carries (under `id`, `draftId`,
`intentId` or `specId`, the keys the dispatch layer reads a target id from) equals
the id the deterministic classification extracted under the same key, so an id the
result carries when none was extracted, or a different one, is not corroborated
(an id the deterministic classification extracted and the result omits is not a
disagreement). A read classification therefore never corroborates a
destructive operation, nor the reverse, and two different read operations do not
corroborate each other. If the deterministic classification is unavailable the
result is not exempt. The exemption is from this AI-only hold only: it never makes
a result dispatch-ready by itself, and every result, exempt or not, must also meet
the conditions of the requirement "A result is dispatch-ready only when it is
resolved and unambiguous, by the catalogue's class". The existing `LOCATION_NOT_GROUNDED` warning is unchanged:
it is still added to a result with a non-empty location that the AI path cannot
have verified against knowledge-base aliases, except for an operation whose
catalogue class is `read` or `destructive`, as the requirement "The
location-grounding warning follows the catalogue's class, and the grounding
status is the deterministic path's on every path" says. A grounding status or a
class label the AI wrote does not switch it off. When it would otherwise carry no
dispatch-gating warning (for example the AI returned an empty location, or named
a read or destructive operation, or a target id, that the deterministic
classification does not corroborate), it SHALL carry an `AI_ONLY_UNCORROBORATED` warning
(`code: "VALIDATION_WARNING"`, `httpStatus: 200`, with a `message` that says the
write was resolved by the AI path alone, names the deterministic path's failure
reason, states that dispatch is withheld and tells the caller to re-send the request with an
explicit operation and, for an existing resource, its id; it does not mention `override:true`,
because the exposure an override lifts is the one this hold exists for), and the decision
SHALL be logged once as a structured entry that carries only the request
identifier, the deterministic path's failure reason and the catalogue class of
each of the two operations (or `absent` when an operation is not in the
catalogue), and never the query, an operation name, a target id or a class label
supplied by the result. The `AI_ONLY_UNCORROBORATED` warning
SHALL NOT be added to a result that already carries a dispatch-gating warning, so
the ordinary AI-only result is unchanged, with two exceptions on a domain-ambiguity result. When the
deterministic path flagged a domain ambiguity, the AI path resolved confidently, and every dispatch-gating warning the
result carries offers override (so `DOMAIN_AMBIGUITY_DIVERGENCE` alone is not "already gated"), the same test applies and the
warning is added when the deterministic classification does not corroborate the operation, in two cases. First, the catalogue's
safety class of the result's operation is `destructive` (`deleteIntent`, `retireSpecification`, `deleteDraft`, and any operation
the catalogue marks destructive; never the `operationClass` label). Second, the class is `conditional` (`replaceIntent`,
`submitExistingDraft`, `replaceDraft`, `authorSpecDraft`, and any operation the catalogue marks conditional) and the result carries
a target id (under `id`, `draftId`, `intentId` or `specId`) that the request does not carry: an id is carried by the request only
when it equals, exactly and in full (case-sensitive), a target id of the deterministic classification or an id that the
classifier's own id rules read from the request text after the noun `intent`, `draft`, `spec` or `specification`, at any
occurrence. The deterministic failure reason that the log entry carries is `DOMAIN_AMBIGUITY` when that path returned no error of its
own. On a domain-ambiguity result the `message` is the one that the requirement "An AI-chosen conditional operation whose target id
the request does not carry is held without override" (capability `dispatch-confirmation-gate`) states: it names the competing
services, names an AI-chosen target id (bounded and masked, never raw), says that dispatch is withheld and closes with one
instruction that names what to send. A create or a read on a domain-ambiguity result, and a conditional operation whose every id the
request carries or that carries no id, keeps the same overridable warnings as before, for example
`DOMAIN_AMBIGUITY_DIVERGENCE` (and `LOCATION_NOT_GROUNDED` on a create whose location is not grounded), and gets no
`AI_ONLY_UNCORROBORATED`; a result that already carries a gating warning that refuses override gets no second one.
The message leaves `override:true` out because
the dispatch layer refuses an override for this hold (see the scenario "An explicit override
is refused for this hold"). Dispatch readiness SHALL otherwise
be determined only by the conditions of the requirement "A result is dispatch-ready
only when it is resolved and unambiguous, by the catalogue's class".

#### Scenario: Typo'd intent resolved by the AI alone
- **WHEN** `lonch laodbanse in Sydni DC` resolves on the AI path and the
  deterministic path failed with `SPEC_NOT_FOUND`
- **THEN** the result has `resolved: true`, carries `DETERMINISTIC_PATH_FAILED`
  and `LOCATION_NOT_GROUNDED` and no other gating warning, and `dispatch.ready`
  is false with no confirmation token

#### Scenario: AI-only write with an empty location
- **WHEN** a write resolves on the AI path alone and the AI's result has an
  empty `constraints.locationId`
- **THEN** the result carries `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is
  false and no confirmation token is issued

#### Scenario: The AI-only warning says that dispatch is withheld
- **WHEN** a write resolves on the AI path alone, the AI's result has an empty
  `constraints.locationId`, and the deterministic path failed with `SPEC_NOT_FOUND`
- **THEN** the `AI_ONLY_UNCORROBORATED` warning's `message` is
  `This write was resolved by the AI path alone; the deterministic path failed (SPEC_NOT_FOUND) and nothing corroborates the result. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.`
- **AND** the `message` does not contain `override`

#### Scenario: AI-only write where the AI claims its location is grounded
- **WHEN** a write with a non-empty location resolves on the AI path alone and
  the AI's own output carries `entityConfidence.locationStatus: "grounded"`
- **THEN** the AI-supplied status is not trusted: the result carries no
  `locationStatus`, it carries `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED` as the same answer without the claim does,
  `dispatch.ready` is false and no confirmation token is issued

#### Scenario: AI labels a write request as a read or destructive operation
- **WHEN** a request that the deterministic classification treats as a write
  resolves on the AI path alone and the AI's own operation class is `read` or
  `destructive`
- **THEN** the AI-supplied class does not make the result exempt and does not
  switch `LOCATION_NOT_GROUNDED` off: with a non-empty location the result
  carries `LOCATION_NOT_GROUNDED`, with an empty one `AI_ONLY_UNCORROBORATED`,
  `dispatch.ready` is false and no confirmation token is issued

#### Scenario: Deterministic classification is unavailable
- **WHEN** a result resolves on the AI path alone and the deterministic path
  returned no operation classification
- **THEN** the result is not exempt and is gated in the same way

#### Scenario: A destructive answer to a request the deterministic path classifies as a read
- **WHEN** the deterministic path classifies the request as a read with no id
  (for example `show me the status of the old gateway`) and fails, and the AI
  answers `resolved: true` with a `deleteIntent` operation, an honest
  `destructive` label and a target id that the request does not contain
- **THEN** the result carries `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false
  and it carries no confirmation token and no confirmation body, and a plain
  `dispatchIntent` call is refused with `DISPATCH_NOT_READY`

#### Scenario: A create the AI labels destructive or read, for a request classified as a read
- **WHEN** the deterministic path classifies the request as a read and fails, and
  the AI answers `resolved: true` with a `createIntent` operation labelled
  `destructive` (or `read`)
- **THEN** `dispatch.ready` is false with no confirmation token, because the
  operation names differ and the class is the catalogue's class of
  `createIntent`, not the label: with an empty location the result carries
  `AI_ONLY_UNCORROBORATED`, and with a non-empty one it carries
  `LOCATION_NOT_GROUNDED`, as the same answer labelled `create` does

#### Scenario: A read does not corroborate a destructive operation, nor the reverse
- **WHEN** an AI-only result names a read operation and the deterministic
  classification names a destructive one, or the AI-only result names a
  destructive operation and the deterministic classification names a read
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: Two different read operations do not corroborate each other
- **WHEN** the deterministic path classifies the request as `getIntent` and fails,
  and the AI answers `resolved: true` with `listIntents`
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: A target id that the deterministic classification did not extract
- **WHEN** an AI-only result names the same read or destructive operation as the
  deterministic classification and carries a target id, and the deterministic
  classification extracted no id, or a different one
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: A class label that the catalogue does not confirm is not trusted
- **WHEN** an AI-only result names an operation the catalogue does not contain,
  or an operation whose `operationClass` label differs from the catalogue's class,
  and the deterministic classification names the same operation
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: An explicit override is refused for this hold
- **WHEN** a caller dispatches a result held with `AI_ONLY_UNCORROBORATED` with `override: true`
- **THEN** the dispatch layer refuses it with `OVERRIDE_NOT_ALLOWED`, issues no confirmation
  token and sends nothing, and a plain dispatch (neither `override` nor `dryRun`) is refused as
  not ready
- **AND** an AI-only result held only by `LOCATION_NOT_GROUNDED` is still accepted with
  `override: true`: a create, conditional or destructive operation returns a confirmation request
  with a newly issued confirmation token

#### Scenario: A result both paths resolved is unaffected
- **WHEN** both the AI path and the deterministic path resolve the intent
  against a knowledge-base location alias
- **THEN** the result is dispatch-ready with a confirmation token and carries
  no `AI_ONLY_UNCORROBORATED` warning

#### Scenario: One path flagged ambiguity and the AI resolved confidently
- **WHEN** the AI resolves the intent confidently to a create, a read, or a conditional operation whose
  every target id the request carries (or that carries none), while the deterministic path flags domain ambiguity
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and only overridable warnings otherwise (a create can also carry
  `LOCATION_NOT_GROUNDED`), and no `AI_ONLY_UNCORROBORATED`

#### Scenario: One path flagged ambiguity and the AI chose a destructive operation nothing corroborates
- **WHEN** the deterministic path flags domain ambiguity on a query that names no verb (its operation
  is `unknown`) and the AI resolves confidently to `deleteIntent` with an id the request does not contain
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false,
  no confirmation token is issued, and the `AI_ONLY_UNCORROBORATED` `message` names the competing services and the AI-chosen
  id and closes with the one instruction that names what to send
- **AND** the same holds for every other operation the catalogue marks destructive, whatever `operationClass`
  label the AI wrote

#### Scenario: One path flagged ambiguity and the AI chose a conditional operation with an id the request does not carry
- **WHEN** the deterministic path flags domain ambiguity on a query that names no verb and the AI resolves confidently to
  `replaceIntent` (or another conditional operation) with an id the request does not carry
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false, no
  confirmation token is issued, and `override:true` is refused
- **AND** when the request carries that id, the result keeps only the overridable `DOMAIN_AMBIGUITY_DIVERGENCE`

#### Scenario: A destructive operation the classifier corroborates on a domain ambiguity is unchanged
- **WHEN** the deterministic path flags domain ambiguity with the same catalogued destructive operation
  as the AI's, and every target id the AI carries is one the classifier extracted
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and no `AI_ONLY_UNCORROBORATED`, as before

#### Scenario: The hold is added once
- **WHEN** a result that already carries `AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE` is
  put through the provenance check again, or already carries a gating warning that refuses override
- **THEN** no second `AI_ONLY_UNCORROBORATED` is added

#### Scenario: Read and destructive operations that the deterministic classification confirms
- **WHEN** a read or destructive operation resolves on the AI path alone and the
  deterministic classification names the same operation, both are in the
  catalogue with a class of `read` or `destructive` that each label confirms, and
  every target id the result carries is one the deterministic classification
  extracted (a result with no id has none to check)
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning and its
  dispatch readiness is determined by the conditions of the requirement "A result
  is dispatch-ready only when it is resolved and unambiguous, by the catalogue's
  class" (it is `resolved` here, so it can be ready)

#### Scenario: Results without an AI path are unaffected
- **WHEN** the result comes from the deterministic path alone, or the AI path
  was skipped
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning

#### Scenario: The hold decision is logged without content
- **WHEN** the hold adds `AI_ONLY_UNCORROBORATED`
- **THEN** exactly one structured entry is logged with the request identifier, the
  deterministic failure reason and the two catalogue classes (or `absent`), and it
  contains no text from the query or from the AI
