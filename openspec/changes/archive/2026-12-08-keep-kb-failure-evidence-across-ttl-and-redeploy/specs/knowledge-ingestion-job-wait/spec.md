## ADDED Requirements

### Requirement: A finished ingest Job is kept 300 seconds unless explicitly configured
Every knowledge-ingest Job SHALL be created with `ttlSecondsAfterFinished` 300, so Kubernetes
deletes it and its pod 300 seconds after it finishes, unless the server's environment sets
`KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` to a whole number of seconds from 1 to 2147483647 written as
decimal digits with no sign, no leading zero and no other character; then the Job SHALL be created
with that value. Any other value, including an empty one, SHALL be ignored and 300 used. The chart
SHALL NOT set the variable, so a deployment that does not set it through `extraEnv` keeps 300.

#### Scenario: The variable is not set
- **WHEN** `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` is unset or empty
- **THEN** the Job manifest has `ttlSecondsAfterFinished: 300`

#### Scenario: The test cluster sets a longer retention
- **WHEN** `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` is `10800`
- **THEN** the Job manifest has `ttlSecondsAfterFinished: 10800`

#### Scenario: An unusable value
- **WHEN** `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` is `0`, `-5`, `1.5`, `1e4`, ` 600`, `0600`, `abc` or
  `2147483648`
- **THEN** the Job manifest has `ttlSecondsAfterFinished: 300`, and the Job can still be applied
