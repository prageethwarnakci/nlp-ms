## MODIFIED Requirements

### Requirement: AI-emitted errors and warnings use the canonical entry shape
Every entry the AI path emits in `errors` or `warnings` SHALL contain a string
`code`, a string `reason`, a string `message` and a numeric `httpStatus`.
Error entries SHALL use `code: "VALIDATION_FAILED"` and warning entries SHALL
use `code: "VALIDATION_WARNING"`; the specific condition (for example
`CONFIDENCE_TOO_LOW`, `LOCATION_NOT_PROVIDED`, `AI_SEMANTICALLY_REASONED`) goes in
`reason`. The AI resolution prompt SHALL show a canonical example of each
failure it instructs the AI to emit, including `CONFIDENCE_TOO_LOW`
(`httpStatus: 422`).

#### Scenario: Confidence failure in the canonical shape is preserved
- **WHEN** the AI path fails an intent with an error entry
  `{ code: "VALIDATION_FAILED", reason: "CONFIDENCE_TOO_LOW", message: "...",
  httpStatus: 422 }`
- **THEN** that entry appears in the `resolveIntent` result's `errors`

#### Scenario: The AI's failure reason is not replaced by the deterministic path's
- **WHEN** both the AI path and the deterministic path fail, and the AI's
  error entry is in the canonical shape
- **THEN** the result's `errors` contain the AI's reason (for example
  `CONFIDENCE_TOO_LOW`) and not only the deterministic path's reason (for
  example `SPEC_NOT_FOUND`)

#### Scenario: Warning in the canonical shape is preserved
- **WHEN** the AI path resolves an intent with a warning entry
  `{ code: "VALIDATION_WARNING", reason: "AI_SEMANTICALLY_REASONED", message: "...",
  httpStatus: 200 }`
- **THEN** that entry appears in the `resolveIntent` result's `warnings`
