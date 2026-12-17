# plugin-execute-body-limit Specification

## Purpose
Defines how large a body the agentic-tools plugin reads from a `POST /execute` call (GitHub issue #643): a longer body is answered 413 before any tool runs, the default limit fits the largest call the server makes, and the chart sets the limit from the content maximum the server uses.

## Requirements

### Requirement: The plugin reads at most a limited number of bytes of a POST /execute body
The `agentic-tools` plugin SHALL read at most `AGENTIC_TOOLS_MAX_BODY_BYTES` bytes of the body of a `POST /execute`. A longer body SHALL be answered 413 with `Connection: close` and the body `{"error":"Request body exceeds the limit of <limit> bytes"}`, and no tool SHALL run. This SHALL hold for the server token, the worker token and with authentication disabled.

- **Declared over the limit:** a request whose `Content-Length` is over the limit SHALL be answered before any of its body is read. With `Expect: 100-continue` it SHALL get no `100 Continue`.
- **Counted over the limit:** a request without `Content-Length` SHALL be answered as soon as the bytes read cross the limit. The plugin SHALL stop reading and SHALL keep none of them.
- **At the limit or under:** the request SHALL be handled as before.
- **No valid token:** the request SHALL get the 401 of `plugin-execute-authentication`, whatever its size.
- **The log:** each such refusal SHALL write one `plugin_body_too_large` line with the caller class and the limit, and nothing the caller sent.

#### Scenario: A declared length over the limit
- **WHEN** a request with the server token or the worker token declares a `Content-Length` one byte over the limit and sends no body
- **THEN** it is answered 413 with `Connection: close`

#### Scenario: A chunked body over the limit
- **WHEN** a request without `Content-Length` has sent more than the limit and has not ended its body
- **THEN** it is answered 413 with `Connection: close`

#### Scenario: A body at the limit
- **WHEN** a valid call's body is exactly the limit
- **THEN** its tool runs

#### Scenario: A request without a token
- **WHEN** a request over the limit has no valid token
- **THEN** it is answered 401

### Requirement: The limit fits the largest call the server makes
The plugin's default limit SHALL be 65,011,712 bytes (`6 × 10,485,760 + 2,097,152`). A value of `AGENTIC_TOOLS_MAX_BODY_BYTES` that is not a whole number above 0 SHALL give the default, with a warning that does not repeat it. The chart SHALL set the variable to `6 × M + 2,097,152`, where `M` is the content maximum the server uses (a whole number set as `KNOWLEDGE_CONTENT_MAX_LENGTH` in `extraEnv` in place of `knowledge.validation.maxContentLength`; a `valueFrom` or `$(VAR)` there is not read), and never below the default, unless `plugins.agentic-tools.env` names the variable, whose entry SHALL then be the only one.

#### Scenario: A document at the content limit
- **WHEN** `knowledge_chunk` is called with 10,485,760 characters of content, each a six-byte escape, and a uri of about 1 MiB, under the default limit
- **THEN** the tool runs

#### Scenario: A raised content limit
- **WHEN** the chart is rendered with `knowledge.validation.maxContentLength` 20000000
- **THEN** the plugin gets 122097152

#### Scenario: A content limit raised through extraEnv
- **WHEN** the chart is rendered with `extraEnv` setting `KNOWLEDGE_CONTENT_MAX_LENGTH` to 20000000
- **THEN** the plugin gets 122097152

#### Scenario: A KB sync file over the limit
- **WHEN** the plugin answers 413 to the `knowledge_chunk` call of one synced file
- **THEN** that file is reported failed, its stored version stays, and the other files are ingested

#### Scenario: A lowered content limit
- **WHEN** the chart is rendered with `knowledge.validation.maxContentLength` 1000
- **THEN** the plugin gets 65011712
