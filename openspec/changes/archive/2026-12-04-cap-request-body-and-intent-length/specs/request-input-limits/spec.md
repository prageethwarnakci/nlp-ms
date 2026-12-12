## ADDED Requirements

### Requirement: Every POST and PUT body is capped before it is buffered
The HTTP server SHALL read the body of every POST and PUT request, on every REST route and on the MCP endpoint, under one byte cap.
- **Declared over the cap:** a request whose declared `Content-Length` is over the cap SHALL be answered 413 with the error code `PAYLOAD_TOO_LARGE` before any of its body is read.
- **Counted over the cap:** a request without `Content-Length` whose body passes the cap SHALL be answered the same way as soon as the cap is passed. The server SHALL stop reading the body and SHALL NOT buffer the rest.
- **Connection:** every such 413 SHALL be sent in full, with `Connection: close`, and the connection SHALL then close.
- **Unchanged:** a body of exactly the cap, or smaller, SHALL be read and handled as before. GET, DELETE and OPTIONS bodies SHALL stay unread.

#### Scenario: A declared body over the cap
- **WHEN** a POST to `/api/v1/nlp/resolutions` declares a `Content-Length` one byte over the cap
- **THEN** the response is 413 with `{ success: false, error: { code: 'PAYLOAD_TOO_LARGE' } }` and `Connection: close`, and the handler for the route does not run

#### Scenario: A chunked body over the cap
- **WHEN** a POST without `Content-Length` sends its body in chunks that together pass the cap
- **THEN** the client receives the 413 `PAYLOAD_TOO_LARGE` response, not a reset connection, and the server reads no further chunk

#### Scenario: The MCP endpoint is capped too
- **WHEN** a POST to the MCP endpoint carries a body over the cap
- **THEN** the response is 413 `PAYLOAD_TOO_LARGE` and no MCP session is created

#### Scenario: A body at the cap
- **WHEN** a POST carries a valid JSON body of exactly the cap in bytes
- **THEN** it reaches its route's handler and gets the same response it gets today

#### Scenario: The server keeps serving after a 413
- **WHEN** a request is refused with 413
- **THEN** the next request on a new connection is handled normally

### Requirement: The body cap follows the knowledge-base content limit
The cap SHALL be `6 × KNOWLEDGE_CONTENT_MAX_LENGTH + 1,048,576` bytes. `KNOWLEDGE_CONTENT_MAX_LENGTH` SHALL be the knowledge-base maximum content length exactly as the knowledge-base ingest enforces it: the default is 10,485,760; an unset or invalid value falls back to the default; so does a value that is not above `KNOWLEDGE_CONTENT_MIN_LENGTH`. The ingest's own content-length check SHALL read the limits from the same function, with the values and messages it has today. No other setting SHALL change the cap.

#### Scenario: The default cap
- **WHEN** `KNOWLEDGE_CONTENT_MAX_LENGTH` is unset
- **THEN** the cap is 63,963,136 bytes

#### Scenario: A raised content limit raises the cap
- **WHEN** `KNOWLEDGE_CONTENT_MAX_LENGTH` is `20000000`
- **THEN** the cap is 121,048,576 bytes

#### Scenario: An invalid content limit gives the default cap
- **WHEN** `KNOWLEDGE_CONTENT_MAX_LENGTH` is `10m`, or is not above `KNOWLEDGE_CONTENT_MIN_LENGTH`
- **THEN** the cap is 63,963,136 bytes, and the ingest's content check uses the default 10,485,760 as it does today

#### Scenario: The uri, the metadata and the JSON around them share the 1 MiB
- **WHEN** an ingest body carries `content` of one character over the content limit, each character a six-byte escape, and metadata that fills the body to exactly the cap
- **THEN** the body reaches the ingest handler, which answers its own 400 `INVALID_CONTENT`; the same body one byte longer is refused with 413

#### Scenario: A maximum-length ingest written entirely with escapes is not refused by the cap
- **WHEN** a knowledge-base ingest's `content` is exactly `KNOWLEDGE_CONTENT_MAX_LENGTH` characters, each written in the body as a six-byte `\uXXXX` escape
- **THEN** the body is not refused with 413, and the ingest handler receives it

### Requirement: resolveIntent refuses an over-long intent with a controlled result
`resolveIntent` SHALL accept an `intent` of at most 2,000 characters, counted as the JavaScript length of the intent as received, before trimming. The limit SHALL apply in the same way on the MCP tool and on `POST /api/v1/nlp/resolutions`, and `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` SHALL stay unchanged.

For a longer intent:
- **The result** SHALL be `resolved: false`, `refinementNeeded: true`, `dispatch: { ready: false }`, and one error `{ code: 'VALIDATION_FAILED', reason: 'INTENT_TOO_LONG', httpStatus: 422 }` whose message states the intent's length and the limit. It SHALL carry the call's `requestId` and, when the caller sent one, its `sessionId`. It SHALL pass the tool's output schema.
- **Nothing else runs:** no AI call, no knowledge-base search and no audit row SHALL follow.
- **The log:** the log line SHALL carry the intent's length and the limit, not its text.

An intent of 2,000 characters or fewer SHALL be resolved as it is today.

#### Scenario: An over-long intent through the MCP tool
- **WHEN** the MCP tool `resolveIntent` is called with an intent of 2,001 characters and a `sessionId`
- **THEN** `structuredContent` has `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false`, one error with reason `INTENT_TOO_LONG`, code `VALIDATION_FAILED` and `httpStatus` 422, the `requestId` and the `sessionId`, and it passes the output schema

#### Scenario: An over-long intent through REST
- **WHEN** `POST /api/v1/nlp/resolutions` carries an intent of 2,001 characters
- **THEN** the response is 200 with `success: true` and `data.result` holding the same result

#### Scenario: Nothing reads an over-long intent
- **WHEN** an intent of 2,001 characters is refused
- **THEN** the AI is not called, no knowledge-base search runs, no audit row is written, and no log line contains the intent's text

#### Scenario: Surrounding whitespace counts
- **WHEN** the intent is a valid 100-character request followed by 1,901 spaces
- **THEN** it is refused with `INTENT_TOO_LONG`

#### Scenario: An intent at the limit is resolved as today
- **WHEN** the intent is exactly 2,000 characters
- **THEN** it is resolved by the same path as today, and no `INTENT_TOO_LONG` error is present

#### Scenario: A missing intent keeps its existing answer
- **WHEN** the REST body has no `intent`, or an intent that is not a string
- **THEN** the result is the existing refinement guidance for a missing intent, not `INTENT_TOO_LONG`
