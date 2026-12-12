# copilot-transient-auth-retry Specification

## Purpose
GitHub Copilot answers a valid request with a transient 401 or 403 at times. This capability fixes the one retry rule
every Copilot request shares (at most 3 attempts in all, retrying only 401 and 403), that a Copilot embedding 403 a retry
recovers does not count toward the embedding circuit breaker, and that no other embedding endpoint is retried on 403 (change
`retry-copilot-embedding-403`).

## Requirements

### Requirement: One retry rule for GitHub Copilot's transient 401 and 403
The system SHALL retry a request to GitHub Copilot that answers HTTP 401 or 403 by one rule: the request SHALL be sent at most
3 times in all; a response with any other status, a success included, SHALL end the retries and be returned as it is; the
body of a response that is retried SHALL be read and discarded before the next attempt; and when every attempt answers 401
or 403, the last response SHALL be returned. The chat path (the `copilot` AI provider) and the embedding path SHALL use this
same rule, so a change to its statuses or its attempt limit applies to both.

#### Scenario: A transient 403 is recovered
- **WHEN** a Copilot request answers 403, then 403, then 200
- **THEN** the request is sent 3 times and the 200 response is returned

#### Scenario: A persistent 403 is returned after the limit
- **WHEN** every attempt of a Copilot request answers 403
- **THEN** the request is sent exactly 3 times and the third 403 response is returned

#### Scenario: Any other status is returned at once
- **WHEN** a Copilot request answers 200, 400, 404, 429 or 500
- **THEN** the request is sent once and that response is returned

#### Scenario: The chat path's behaviour is unchanged
- **WHEN** the `copilot` AI provider sends a chat request through either the Anthropic-compatible or the OpenAI-compatible
  surface
- **THEN** each attempt still carries the resolved token and the Copilot headers, and is retried by the rule above

### Requirement: A Copilot embedding 403 that a retry recovers does not count toward the embedding circuit breaker
When the `openai` embedding provider sends its requests to a base URL whose host is `githubcopilot.com` or a subdomain of it,
the embedding path SHALL send each embedding request through the Copilot retry rule, below the AI SDK and inside the
`embedding-api` circuit breaker. A call whose retry succeeds SHALL be recorded by the breaker as a success and SHALL NOT be
recorded as a failure; a call whose every attempt fails SHALL be recorded as one failure. This SHALL hold for single and
batch embedding calls.

#### Scenario: One false 403, then success
- **WHEN** `OPENAI_API_KEY` is not set, `EMBEDDINGS_API_KEY` is set, `EMBEDDINGS_BASE_URL` is `https://api.githubcopilot.com`,
  and the endpoint answers an embedding request with 403 and then with a valid embedding
- **THEN** the call returns the embedding, the endpoint is called twice, and the breaker records one success and no failure

#### Scenario: A batch embedding call with one false 403
- **WHEN** the same configuration is used and the endpoint answers a batch embedding request with 403 and then with valid
  embeddings
- **THEN** the batch call returns the embeddings and the breaker records no failure

#### Scenario: 403 on every attempt
- **WHEN** the same configuration is used and the endpoint answers every attempt with 403
- **THEN** the call fails, the endpoint is called exactly 3 times, and the breaker records exactly one failure

#### Scenario: A Copilot subdomain
- **WHEN** `EMBEDDINGS_BASE_URL` is `https://api.business.githubcopilot.com` and the endpoint answers 403 and then a valid
  embedding
- **THEN** the call returns the embedding

### Requirement: Other embedding endpoints are not retried on 403
The embedding path SHALL NOT apply the Copilot retry rule to any endpoint whose host is not `githubcopilot.com` or a
subdomain of it, including native OpenAI, any other `EMBEDDINGS_BASE_URL`, a host that only contains `githubcopilot.com` as
a label, Google and Amazon Bedrock. For those, a 403 SHALL fail the call after one request, as before this requirement.

#### Scenario: Native OpenAI, even with a Copilot base URL configured
- **WHEN** `OPENAI_API_KEY` is set and `EMBEDDINGS_BASE_URL` is `https://api.githubcopilot.com`, and the endpoint answers 403
- **THEN** the request goes to `api.openai.com`, is sent once, and the call fails with the breaker recording one failure

#### Scenario: Another OpenAI-compatible endpoint
- **WHEN** `OPENAI_API_KEY` is not set and `EMBEDDINGS_BASE_URL` is `https://llm.example.test/v1` or
  `https://githubcopilot.com.example.test/v1`, and the endpoint answers 403
- **THEN** the request is sent once and the call fails

#### Scenario: Google
- **WHEN** `EMBEDDINGS_PROVIDER` is `google` and the endpoint answers 403
- **THEN** the request is sent once and the call fails
