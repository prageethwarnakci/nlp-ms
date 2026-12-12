## ADDED Requirements

### Requirement: A semantically reasoned resolution is flagged with a non-gating warning
When an intent resolves because the AI path inferred the intended term for a
misspelled service type or location (a term that was not an exact
knowledge-base alias), the result SHALL include a warning with
`code: "VALIDATION_WARNING"`, `reason: "AI_SEMANTICALLY_REASONED"`, a
human-readable `message` naming the input term(s) and the term(s) the AI
resolved them to (in the form `AI semantically reasoned '<input term>' to
'<resolved term>'.`), and `httpStatus: 200`. The AI writes this warning; it is
informational and is not verified against the knowledge base. This warning
SHALL NOT, on its own, make the result not dispatch-ready; dispatch protection
for a result resolved by the AI path alone comes from the requirement below,
not from this warning. The AI resolution prompt SHALL NOT name the retired
reason `INPUT_TYPO_CORRECTED`.

#### Scenario: A semantically reasoned resolution carries the warning
- **WHEN** an intent resolves only because the AI path inferred the intended
  term for a misspelled service type or location
- **THEN** the result's `warnings` include an `AI_SEMANTICALLY_REASONED` entry
  in the canonical warning shape

#### Scenario: The warning alone does not block dispatch
- **WHEN** a resolved result has an `AI_SEMANTICALLY_REASONED` warning and no
  other dispatch-gating condition (for example a result where the
  deterministic path also resolved the same service and location)
- **THEN** the `AI_SEMANTICALLY_REASONED` warning does not set
  `dispatch.ready` to false

#### Scenario: The prompt names the new reason and not the retired one
- **WHEN** the AI resolution prompt is rendered
- **THEN** it instructs the AI to emit `AI_SEMANTICALLY_REASONED` for this case
  and does not contain the text `INPUT_TYPO_CORRECTED`

## REMOVED Requirements

### Requirement: Typo correction is flagged with a non-gating warning
**Reason**: Its text and scenarios name the warning by the reason
`INPUT_TYPO_CORRECTED` and describe it as a correction of the input. No
correction step runs before the AI: the AI receives the text as typed and
reasons to the intended term itself, so the warning is renamed for what
happened. A requirement title cannot be renamed through a MODIFIED delta (and
one title cannot appear in both REMOVED and ADDED), so the requirement is
replaced by an equivalent one under a new title. The trigger, the AI-written and
informational nature of the warning, `code`, `httpStatus` and the non-gating
behaviour are unchanged.
**Migration**: See "A semantically reasoned resolution is flagged with a
non-gating warning" above. Hard rename, no alias: a consumer that matches on the
reason `INPUT_TYPO_CORRECTED` must match `AI_SEMANTICALLY_REASONED` instead.
Audit rows already written keep the old reason and are not migrated.
