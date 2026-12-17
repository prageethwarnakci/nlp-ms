# integration-ai-provider-stub Specification

## Purpose
Lets an integration test supply the exact answer an AI model would return for a given request, so the service's AI-dependent behaviour can be tested end to end without calling a live, nondeterministic provider. It is test infrastructure: it changes no production behaviour.

## Requirements

### Requirement: A test can script the exact AI answer for a request

The integration test cluster SHALL be able to run with an AI provider stand-in that answers the service's chat-completion requests with an answer a test registered beforehand. The answer SHALL reach the service through the same provider code path a live provider uses, so the service's own parsing, validation and merge of the AI answer run unchanged. A script SHALL be able to supply one of: a JSON object returned as the model's message, a non-JSON text returned as the model's message, or an HTTP error status from 400 to 599 (with an optional body) returned in place of a completion. A script MAY also delay its reply by a stated number of milliseconds.

#### Scenario: A scripted JSON answer reaches the service as the model's reply

- **WHEN** a test registers a script with a JSON answer for an intent and the service resolves that intent
- **THEN** the service receives that JSON as the content of one assistant message that ends the conversation, and treats it as the AI's reading of the intent

#### Scenario: A scripted non-JSON answer reaches the service as the model's reply

- **WHEN** a test registers a script with a text answer that is not JSON and the service resolves that intent
- **THEN** the service receives that text as the assistant message and handles it as an AI answer it cannot parse

#### Scenario: A scripted error status stands in for a provider failure

- **WHEN** a test registers a script with an HTTP error status and the service resolves that intent
- **THEN** the service sees a provider error with that status instead of a completion

### Requirement: A script is chosen by the intent in the request

The stub SHALL choose the script to answer a request by finding the registered scripts whose match text occurs in the last user message of the request, and SHALL use the one with the longest match text. The stub SHALL NOT require an authorization header, SHALL ignore any query string, and SHALL accept the completion route both with and without a `/v1` path prefix.

#### Scenario: The longest matching script wins

- **WHEN** two registered scripts both match the request's last user message and one match text is longer
- **THEN** the stub answers with the script that has the longer match text

#### Scenario: A script that does not occur in the last user message is not used

- **WHEN** a script's match text appears only in the system message or an earlier message
- **THEN** the stub does not use that script for the request

### Requirement: A request with no matching script fails loudly

When no registered script matches a request, the stub SHALL answer with an HTTP 400 and an error body that says no script matches, SHALL record the request as unmatched, and SHALL NOT invent an answer. The status SHALL be one the service does not retry, so a forgotten script cannot pass silently or be masked by a retry.

#### Scenario: An unscripted request is rejected and recorded

- **WHEN** a request arrives and no script matches it
- **THEN** the stub answers HTTP 400 with an error body naming the missing script and records the request as unmatched

### Requirement: Calls to the stub can be read back

The stub SHALL record each request it answers against the script that answered it, keeping the request's last user message, the model name and the names of the tools offered, and SHALL return those records on request for a given script. The number of records kept per script SHALL be bounded.

#### Scenario: A test reads what the service sent

- **WHEN** the service has resolved a scripted intent and the test reads the calls for that script
- **THEN** it receives at least one record whose last user message contains the intent

### Requirement: Scripts are isolated per test

Each script SHALL be registered, replaced and removed by its own identifier, and removing or replacing one script SHALL NOT affect another. A test SHALL be able to remove its own script when it finishes, whether it passed or failed. Because scripts are chosen by the intent, tests that use different intents SHALL be able to run at the same time against one stub.

#### Scenario: Two tests with different intents run at the same time

- **WHEN** two tests register scripts for two different intents and resolve them concurrently
- **THEN** each resolution is answered by its own test's script and each test reads back only its own calls

#### Scenario: Removing a script leaves the others in place

- **WHEN** a test removes its script
- **THEN** other registered scripts still answer, and a later request for the removed script's intent is treated as unscripted

#### Scenario: Removing a script that is not registered succeeds

- **WHEN** a test removes a script identifier that is not registered, for example because its cleanup runs twice
- **THEN** the stub acknowledges success, so a repeated cleanup cannot hide the test's own failure

### Requirement: The stub's control interface reports failures

Registering, removing and reading scripts SHALL each return a machine-readable acknowledgement that states success or the reason for failure, and a request to register a script that is malformed (no identifier, no match text, no answer, or more than one kind of answer) SHALL be rejected with a failure acknowledgement rather than stored. The test helper that drives the interface SHALL raise an error when the acknowledgement is missing, empty or reports failure, and when the control call does not answer within a bounded time, so a failed or stalled registration cannot let a test pass against the wrong answer or hang it.

#### Scenario: A malformed script is rejected

- **WHEN** a test submits a script with no match text
- **THEN** the stub rejects it with a failure acknowledgement and stores nothing

#### Scenario: The helper does not hide a failed registration

- **WHEN** the control call produces no output or reports failure
- **THEN** the helper raises an error that names the script and the failure

### Requirement: The stub bounds the resources a request can use

The control interface is unauthenticated and reachable by every pod in the test cluster, so the stub SHALL bound what one request or one client can make it hold. A request body SHALL be rejected with HTTP 413 once it exceeds 256 KiB on the control interface or 1 MiB on the completion route, without buffering more than that limit. A request that does not finish sending within 30 seconds SHALL be closed. At most 100 scripts SHALL be registered at one time; registering a new identifier beyond that SHALL be rejected with HTTP 429 and a failure acknowledgement, while replacing an existing identifier SHALL always be allowed. A script's delay SHALL NOT exceed 30000 milliseconds, and a larger value SHALL be rejected as malformed. A request that has not finished sending its headers within 10 seconds SHALL be closed. At most 64 connections SHALL be served at the same time and further connections SHALL be refused. A request that waits for a delayed answer SHALL NOT keep its request body in memory while it waits, and a request whose client has gone away SHALL stop holding its delayed answer. The memory kept for recorded calls SHALL be bounded by the number of calls kept and the size of their truncated fields, not by the size of the requests that produced them. After rejecting any such request the stub SHALL keep answering other requests.

#### Scenario: An oversized body is rejected and the stub stays up

- **WHEN** a client sends a control request body larger than 256 KiB, or a completion request body larger than 1 MiB
- **THEN** the stub answers HTTP 413, does not store anything, and a following health check still answers 200

#### Scenario: The script count is capped but a replacement is still allowed

- **WHEN** 100 scripts are registered and a test registers a 101st distinct identifier
- **THEN** the stub rejects it with HTTP 429 and a failure acknowledgement, and re-registering one of the 100 existing identifiers still succeeds

#### Scenario: An excessive delay is rejected

- **WHEN** a test submits a script with a delay above 30000 milliseconds
- **THEN** the stub rejects it as malformed with a failure acknowledgement and stores nothing

#### Scenario: Large requests do not inflate the memory kept for recorded calls

- **WHEN** many completion requests close to the 1 MiB limit are answered and recorded
- **THEN** the memory the stub retains after garbage collection stays proportional to the truncated recorded fields, not to the sizes of the requests

#### Scenario: A disconnected client does not hold a delayed answer

- **WHEN** a client disconnects while its delayed answer is pending
- **THEN** the stub releases that request's pending delay and keeps serving other requests

#### Scenario: Connections beyond the cap are refused

- **WHEN** more than 64 connections are open at the same time
- **THEN** the stub refuses the further connections and keeps serving the ones it has

#### Scenario: A delayed request does not hold its body

- **WHEN** several completion requests close to the 1 MiB limit are waiting for a delayed answer
- **THEN** the memory the stub retains while they wait stays proportional to their recorded fields, not to the sizes of their bodies

### Requirement: The stub is selected only on an explicit opt-in

The integration runner SHALL deploy the stub and point the service's AI provider settings at it only when the opt-in `AI_STUB=true` is set. With the opt-in, the runner SHALL set the provider, model, key and base URL for the run itself, ignoring any provider settings in the caller's environment, and SHALL reserve the stub's resources in its cluster headroom check. Without the opt-in, the runner's behaviour SHALL be unchanged. The opt-in SHALL replace only the chat model: embeddings SHALL still use their own configuration and credential, which the run therefore still requires.

#### Scenario: The opt-in selects the stub

- **WHEN** the runner starts with `AI_STUB=true` and a caller who also has a live provider configured
- **THEN** the cluster is deployed with the stub as the AI provider and the live provider's settings are not used

#### Scenario: Without the opt-in nothing changes

- **WHEN** the runner starts without `AI_STUB`
- **THEN** no stub is deployed, the provider settings are the caller's, and the headroom check is the one it was before

### Requirement: The stub batch does not run against a live provider

The tests that rely on the stub SHALL be listed in a batch of their own that a full local run does not include, because that run uses the caller's live provider. The batch SHALL be runnable by an npm script that sets the opt-in, and SHALL run in CI as its own job that sets the opt-in. Every integration test file SHALL remain claimed by a batch, a CI job or a documented exclusion.

#### Scenario: A full local run does not run the stub tests

- **WHEN** the runner executes every batch in its default order
- **THEN** the stub batch is not among them

#### Scenario: The coverage audit still passes

- **WHEN** the integration test coverage audit runs after the change
- **THEN** it reports every integration test file as claimed, including the example test

### Requirement: An example integration test exercises the stub through the REST handler

The repository SHALL contain at least one integration test that resolves an intent through `POST /api/v1/nlp/resolutions` against the stub, with a positive case and a negative case. The positive case SHALL script a valid AI answer that agrees with the deterministic reading of the intent and assert that the intent resolves, that the AI path ran, and that the stub received the intent. The negative case SHALL script an answer or error the service cannot use and assert that the deterministic result is still returned with a warning whose reason is `AI_PATH_FAILED`. The negative case SHALL assert reason codes only and SHALL NOT assert on AI-written or provider-written message text. The example SHALL NOT assert on the defects tracked in issues #239 and #240 or on the #237 repro.

#### Scenario: Positive case resolves with the scripted AI answer

- **WHEN** the test scripts a valid AI answer for a canonical intent and resolves it
- **THEN** the result is resolved, carries no `AI_PATH_FAILED` warning, and the stub has recorded a call containing the intent

#### Scenario: Negative case falls back to the deterministic result

- **WHEN** the test scripts a non-JSON answer or a 400 for a different canonical intent and resolves it
- **THEN** the result is still resolved from the deterministic path and carries a warning with reason `AI_PATH_FAILED`

### Requirement: The change leaves production behaviour untouched

The stub, its manifest, its runner opt-in and its tests SHALL NOT change any file under `src/`, any Helm chart template or value, or any REST or MCP contract. The stub SHALL be reachable only inside the test cluster and SHALL NOT be part of the production chart.

#### Scenario: No production file is changed

- **WHEN** the change is reviewed against the main branch
- **THEN** no file under `src/` and no file under `charts/` is modified
