## MODIFIED Requirements

### Requirement: Conflict outcomes are reported as HTTP 409 by the REST API
When an ingest through `POST` or `PUT /api/v1/knowledge` ends with the error code `INGEST_VERSION_CONFLICT` or `INGEST_SUPERSEDED`, the REST API SHALL respond with HTTP status 409 and the error envelope's `code` set to that code, with the conflict payload below as the envelope's `message` and `details`. Every other failed ingest SHALL still respond with HTTP 500 and `INGEST_ERROR`. The success response, the request body and the paths SHALL NOT change.

The conflict payload SHALL be built from the failed result's code and an allow-list of its fields, in direct mode and in job mode alike, by one function; nothing else of the result SHALL be copied into it. Its keys are:
- `message`: a fixed text for the code, never the result's own message. For `INGEST_VERSION_CONFLICT`: `Could not claim a version for this document: other ingests of the same uri claimed the version it derived on every attempt. Nothing was stored; retry the ingest.` For `INGEST_SUPERSEDED`: `This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace the current version; the details give its version and the current one.`
- `operation`: `ingest`.
- `code`: the conflict code.
- `version` and `currentVersion`: copied only when the result's value is a non-negative safe integer.
- `retired`: copied only when the result's value is a boolean.
- `attempts`: copied only when the result's value is a non-negative safe integer.
- `error`: a copy of `message`, present only when the result has a string `error` (job mode adds it), so that both modes keep the keys they had.

The result's own `message`, its `uri` and every other field it carries SHALL NOT be in the payload. The `message` does not contain the version numbers, which are in the details.

#### Scenario: A superseded write is a 409
- **WHEN** an ingest through `PUT /api/v1/knowledge` returns the error code `INGEST_SUPERSEDED`
- **THEN** the response status is 409, `error.code` is `INGEST_SUPERSEDED`, `error.message` is the fixed text of that code, and `error.details` carries the version and current version

#### Scenario: A lost claim is a 409
- **WHEN** an ingest returns the error code `INGEST_VERSION_CONFLICT`
- **THEN** the response status is 409, `error.code` is `INGEST_VERSION_CONFLICT` and `error.message` is the fixed text of that code

#### Scenario: A conflict's own message and extra fields do not reach the caller
- **WHEN** the failed result carries one of the two codes and also a `message` of over 500 characters that spans lines and holds a credential-shaped value, a `uri`, and a field the allow-list does not name
- **THEN** the response is still 409 with that code, and neither `error.message` nor `error.details` holds the result's message, the credential-shaped value, the `uri` or the extra field

#### Scenario: Direct mode and job mode answer the same body
- **WHEN** the same conflict is returned by the in-process ingest and by the Job worker
- **THEN** `error.code`, `error.message` and the keys of `error.details` are the same (job mode alone has the `error` copy of the message), and the values of `version`, `currentVersion`, `retired` and `attempts` are the ones the result carried

#### Scenario: A listed field of the wrong type is left out
- **WHEN** the failed result carries `version: "2"`, `retired: "yes"` or `attempts: -1`
- **THEN** the payload has no `version`, no `retired` and no `attempts`

#### Scenario: An ordinary ingest failure is still a 500
- **WHEN** an ingest fails for any other reason (for example the embedding service is down)
- **THEN** the response status is 500 and `error.code` is `INGEST_ERROR`, as before
