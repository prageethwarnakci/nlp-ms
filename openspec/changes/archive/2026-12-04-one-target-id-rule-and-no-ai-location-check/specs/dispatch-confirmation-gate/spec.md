## MODIFIED Requirements

### Requirement: The id-required renegotiation reads the target id the way the dispatcher does
`resolveIntent` SHALL return `renegotiationReason: "TARGET_ID_REQUIRED"` for an in-scope, explicitly stated read or destructive
operation that requires a target only when the target names no id under any key the dispatcher reads (`id`, `draftId`, `intentId`,
`specId`). A result whose target names its id under `id` SHALL receive the same dispatch decision as the same id under `intentId`.
`resolveIntent` SHALL return `renegotiationReason: "TARGET_DRAFT_REQUIRED"` for a `submitExistingDraft` or `authorSpecDraft`
operation only when its target names no id under any of those four keys either. A draft operation whose target names its id under
`intentId`, `id` or `specId` SHALL receive the same dispatch decision as the same id under `draftId`. No such result SHALL become
dispatch-ready, or be issued a confirmation token, because of this requirement.

#### Scenario: An AI target id under `id`
- **WHEN** an AI-only or diverging result carries a `getIntent` or `deleteIntent` with `target: { id: "int-777" }`
- **THEN** the result keeps that target, its `renegotiationReason` is not `TARGET_ID_REQUIRED`, it is withheld by
  `AI_ONLY_UNCORROBORATED` or `OPERATION_DIVERGENCE`, it has no confirmation token, and its decision equals the one for
  `target: { intentId: "int-777" }`

#### Scenario: No id under any key
- **WHEN** an AI-only `getIntent` carries no target or an empty one
- **THEN** the result has `renegotiationReason: "TARGET_ID_REQUIRED"` and `dispatch: { ready: false }`

#### Scenario: An MCP caller cannot post `target.id` back
- **WHEN** a result held with `target: { id }` is posted to `dispatchIntent` through its MCP input schema with `override: true`
- **THEN** the schema removes `id`, and the call is refused with `MISSING_TARGET_ID`, with no confirmation token and no request

#### Scenario: A draft id under another key is not asked for again
- **WHEN** an AI-only or diverging result carries a `submitExistingDraft` or `authorSpecDraft` whose target names its id under
  `intentId`, `id` or `specId`
- **THEN** the result keeps that target, has no `renegotiationReason` of `TARGET_DRAFT_REQUIRED`, is withheld by
  `LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED` or `OPERATION_DIVERGENCE`, has no confirmation token, and its decision equals
  the one for the same id under `draftId`

#### Scenario: A draft operation with no id under any key
- **WHEN** a `submitExistingDraft` names no target id, whether the AI wrote it or the deterministic path resolved
  `submit existing draft`
- **THEN** the result has `renegotiationReason: "TARGET_DRAFT_REQUIRED"` and `dispatch: { ready: false }`, as before

#### Scenario: Both paths resolve the same draft operation
- **WHEN** both paths resolve `submit the draft intent specification ispec-edge-001` as `authorSpecDraft` and the AI names the id
  under `intentId` or `id`
- **THEN** the result's target is the deterministic one, `{ draftId: "ispec-edge-001" }`, as before
