## ADDED Requirements

### Requirement: An unverified-location warning states that dispatch is withheld
The `message` of the `LOCATION_NOT_GROUNDED` warning SHALL say that the resolved
location could not be verified deterministically against knowledge base aliases, SHALL
say that dispatch is withheld, and SHALL tell the caller to confirm the location before
using `override:true`. It SHALL NOT call the non-AI path "regex" and SHALL NOT attribute
the resolution to the AI: the warning is raised for any resolved write whose location is
not grounded, whichever path or paths produced it (the AI step, when there was one, is
reported by `AI_SEMANTICALLY_REASONED`). Only the wording changes: the warning keeps its
`code`, `reason` and `httpStatus`, is emitted under the same conditions, carries the same
interpolated location id, and gates dispatch exactly as before (the dispatch gate reads
`reason`, not `message`).

#### Scenario: Message text for an unverified location
- **WHEN** a resolved write has a non-empty location id that is not verified against the
  knowledge base aliases
- **THEN** the `LOCATION_NOT_GROUNDED` warning's `message` is
  `Location "<location id>" was resolved but could not be verified deterministically against knowledge base aliases, so dispatch is withheld. Confirm the location, then use override:true to dispatch.`

#### Scenario: The message names neither regex nor the AI
- **WHEN** a `LOCATION_NOT_GROUNDED` warning is emitted, whether the location came from
  the AI path, from the deterministic path or from both agreeing
- **THEN** its `message` contains the word "deterministically", does not contain the word
  "regex" in any letter case, and does not contain the word "AI"

#### Scenario: Reason, code and gating are unchanged
- **WHEN** a result carries `LOCATION_NOT_GROUNDED`
- **THEN** the warning's `code` is `VALIDATION_WARNING`, its `httpStatus` is `200` and its
  `reason` is `LOCATION_NOT_GROUNDED`
- **AND** `dispatch.ready` is false and no confirmation token is issued, exactly as
  before the wording change
