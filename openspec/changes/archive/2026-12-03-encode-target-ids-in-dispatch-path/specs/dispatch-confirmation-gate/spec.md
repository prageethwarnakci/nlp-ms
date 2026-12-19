## ADDED Requirements

### Requirement: A target id fills its request path as one encoded path segment
Wherever a catalogue path that takes `{id}` or `{draftId}` is filled with a target id (the path `resolveIntent` signs, the
`needs_confirmation` preview, a dry run, a read and a write that `dispatchIntent` sends), the id SHALL be encoded with
`encodeURIComponent` before it fills the placeholder, so that it fills exactly one path segment and no character of it is read as
a path, query or fragment delimiter, a dot segment, a replacement pattern or another placeholder. An id made only of characters
that `encodeURIComponent` leaves unchanged SHALL fill the path exactly as before, so its signed confirmation body and token are
unchanged. An id that cannot fill one segment naming one resource SHALL be refused: a value that is not a string, the strings
`.` and `..`, and a string that `encodeURIComponent` cannot encode (one with an unpaired surrogate). `dispatchIntent` SHALL refuse
such a result before it builds, signs or verifies a confirmation body, with `status: "needs_renegotiation"` and `error.code:
"INVALID_TARGET_ID"`, SHALL send no request to IC-MS or ID-MS and SHALL issue no token; the error message and the one log line for
the refusal SHALL NOT include the id. The empty string SHALL remain "no id", as before. An operation whose catalogue path takes no
id SHALL NOT be refused for its target. A confirmation token signed over a path the encoding now builds differently SHALL be
refused (`CONFIRMATION_MISMATCH` naming `path`, or `INVALID_TOKEN` when the body is rebuilt from the posted result) and SHALL NOT
cause a request to any path.

#### Scenario: An honest id fills the same path, and its token still dispatches
- **WHEN** a result for a catalogue operation whose path takes an id carries an id the deterministic extractor or the AI shape
  check can produce (for example `int-1234`, `draft-77`, `ispec.v1`, `draft_77`)
- **THEN** the signed `path`, the confirmation token, the dry-run `request.path` and the request sent are the same as before this
  change

#### Scenario: Delimiters in an id stay inside one segment
- **WHEN** a result posted to `dispatchIntent` for a read whose path takes `{id}` carries an id that contains `/`, `..` inside a
  longer id, `?`, `#`, `%`, a space, a tab, a newline, a non-ASCII character, `$` or `{draftId}`
- **THEN** the dry-run `request.path` is the catalogue path with the id's `encodeURIComponent` form as its last segment, and the
  GET that is sent goes to that same path on the IC-MS or ID-MS host, not to another resource

#### Scenario: An id that cannot be one segment is refused before anything is signed or sent
- **WHEN** a result posted to `dispatchIntent` for an operation whose path takes an id carries `.`, `..`, a non-string id, or a string
  with an unpaired surrogate, as a dry run, a read, a write with a token, or with `override: true` and no token
- **THEN** the result has `status: "needs_renegotiation"` and `error.code: "INVALID_TARGET_ID"`, no confirmation token is returned,
  no request is sent, and neither the error message nor any log line contains the id

#### Scenario: An empty id is still no id
- **WHEN** a write whose path takes an id carries an empty id
- **THEN** the dispatch outcome is `MISSING_TARGET_ID`, as before this change

#### Scenario: A token signed before this change for an id that now encodes differently is refused
- **WHEN** a real dispatch carries a confirmation body and token signed over the raw path of an id that `encodeURIComponent` changes,
  posted as ready with that body, or posted not ready with `override: true`
- **THEN** the result has `status: "rejected"` with `error.code` `CONFIRMATION_MISMATCH` naming `path`, or `INVALID_TOKEN`, and no
  request is sent to any path

#### Scenario: A token signed before this change for an honest id still dispatches the same request
- **WHEN** a real dispatch carries a confirmation body and token signed before this change for an id made of unreserved characters
- **THEN** the token verifies and the requests sent are the ones that body describes

#### Scenario: A target the path does not use is not checked
- **WHEN** a create or a list operation carries a target with `..` or a non-string id
- **THEN** the request is built and handled as before this change
