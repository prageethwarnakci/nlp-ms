## ADDED Requirements

### Requirement: A read or destructive result is recognised by the catalogue class of its operation
The service SHALL decide that a result carries no `reasoning` because its operation is a read or a destructive one by the
class the operation catalogue gives that operation, and SHALL NOT decide it by the `operationClass` label on the returned
operation. Only for an operation the catalogue does not hold SHALL the label decide. The authoring of a specification SHALL
still be recognised by the operation name. A result with no `reasoning` SHALL carry no `DETERMINISTIC_PATH_PARTIAL` warning,
as before. For a result whose label is the catalogue class of its operation, which is every result the classifier produces and
every AI answer written as the prompt asks, the `reasoning` and the warnings SHALL be unchanged.

#### Scenario: A destructive operation whose class label is broken has no reasoning
- **WHEN** the AI's operation is `deleteIntent` with an `operationClass` that is missing, of the wrong type, `null` or outside the
  vocabulary, so the service keeps the object with the class `unknown`, and the deterministic path classified a read
- **THEN** the result has no `reasoning` and no `DETERMINISTIC_PATH_PARTIAL` warning, as for the same answer with the class
  `destructive`; its `OPERATION_DIVERGENCE` warning and its dispatch decision are unchanged

#### Scenario: A read operation labelled with a wrong class has no reasoning
- **WHEN** the returned operation is a catalogue read, for example `listIntents`, and its label is `unknown` or `create`
- **THEN** the result has no `reasoning`

#### Scenario: A write labelled read has reasoning
- **WHEN** the returned operation is a catalogue write, for example `createIntent`, and its label is `read`
- **THEN** the result has a `reasoning` block, built as for any write

#### Scenario: An operation the catalogue does not hold falls back to the label
- **WHEN** the returned operation is `unknown`, or another name the catalogue does not hold
- **THEN** the result has no `reasoning` if its label is `read` or `destructive`, and has one otherwise, as before

#### Scenario: An honest result is unchanged for every catalogued operation
- **WHEN** the returned operation is any catalogued operation with its catalogue class as the label
- **THEN** the result has a `reasoning` block exactly when it had one before this requirement: unless the class is `read` or
  `destructive`, or the operation is `createSpecification` or `authorSpecDraft`
