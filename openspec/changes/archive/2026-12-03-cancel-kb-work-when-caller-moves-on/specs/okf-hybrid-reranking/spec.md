## ADDED Requirements

### Requirement: A reranking call that times out is cancelled, not left running
When the reranking step's timeout elapses before the AI provider has answered, the system SHALL signal the provider call to stop (abort it), in addition to returning the vector-similarity-ordered candidate set, so that a request that has already moved on does not keep consuming provider time and cost. The signal SHALL be offered to every provider through the provider interface as an optional input, so a caller that does not pass it and a provider that ignores it behave as they do today. Whether or not a provider honors the signal, the timeout SHALL still end the wait at the same moment and the failure SHALL still be handled as the requirement "Reranking failure degrades gracefully, never fails the query" describes. A reranking call that finishes in time, errors, or returns an invalid response SHALL NOT be aborted by the timeout, and the timeout SHALL NOT stay armed after the call has finished.

#### Scenario: The provider call is aborted when the timeout elapses
- **WHEN** the AI provider has not answered when the reranking timeout elapses
- **THEN** the abort signal passed to the provider call becomes aborted, the query still returns successfully in vector-similarity order, no rerank score is set on any result, and the failure is logged

#### Scenario: A call that finishes in time is not aborted
- **WHEN** the AI provider answers with a valid score list before the reranking timeout
- **THEN** the abort signal is never aborted, the results are reranked as before, and no timeout is left pending

#### Scenario: A provider that ignores the signal still cannot hold the query
- **WHEN** the AI provider ignores the abort signal and never answers
- **THEN** the query still returns successfully in vector-similarity order when the timeout elapses

#### Scenario: A provider error or an invalid response is not an abort
- **WHEN** the AI provider rejects, or answers with an invalid score list, before the timeout
- **THEN** the abort signal is not aborted by the timeout, and the query returns in vector-similarity order as the existing requirement describes
