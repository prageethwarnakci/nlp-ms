## Purpose

Text written by the AI model or by the AI provider must not reach a `resolveIntent` caller or an
operator's log without a length bound, and must never be able to stand in for text or a reason the
service owns. This capability fixes the one shared bound and what four channels do with such text.

## ADDED Requirements

### Requirement: AI-written text is bounded by one shared rule with two named bounds
Every place that lets AI-written or provider-written text reach a caller or a log SHALL bound it
with the same rule, not a per-site copy. The rule has two named bounds: a text bound of 500
characters, for messages, and an identifier bound of 64 characters, for a `reason`, a `code` and a
service-type name. Applied as text (the default), the rule SHALL turn the value into one line (every
run of whitespace becomes one space, the ends are trimmed), redact credential-shaped content, and, if
the result is longer than the bound, cut it so that the whole result, including the marker
`...(truncated)`, is at most the bound. Text that fits SHALL be returned whole. Applied as an
identifier, the rule SHALL only cut a value that is longer than the bound, with no trimming, no
whitespace change and no redaction, and SHALL return a value that already fits unchanged. The rule
SHALL accept a value of any type and any size (text longer than 1 MiB is cut to that size before it is
redacted, and a result cut that way still ends with the marker), SHALL NOT throw, and SHALL give a fixed placeholder for a value that
cannot be converted to a string. Both bounds SHALL be named constants, not literals at the sites.

#### Scenario: Text within the bound is returned as written
- **WHEN** the AI writes the warning message `AI semantically reasoned 'laodbanse' to 'load balancer'.`
- **THEN** the message the caller sees is that text, unchanged

#### Scenario: Over-long text is cut, single-line, with the marker
- **WHEN** the AI writes a message of 5000 characters that contains newlines
- **THEN** the text the caller sees is one line of at most 500 characters and ends with
  `...(truncated)`

#### Scenario: A credential-shaped value in text is redacted
- **WHEN** the AI writes a message that contains `Authorization: Bearer abc123`
- **THEN** the text the caller sees does not contain `abc123`

#### Scenario: An identifier is cut by length only
- **WHEN** the rule is applied as an identifier to a value of 200 characters, and to the value
  `" AI_ONLY_UNCORROBORATED"`
- **THEN** the first result is 64 characters, and the second is returned exactly as given, with its
  leading space

#### Scenario: A value that is not text does not throw
- **WHEN** the rule is applied to `undefined`, to a number, to an object whose conversion to a string
  throws, and to an object with no prototype
- **THEN** each call returns a string and none throws

#### Scenario: A very large value does not throw and is still redacted
- **WHEN** the rule is applied to `token="` followed by 9 MiB of the letter `a`, and to 3 MiB of
  `Error during investigation: ` followed by a JSON body `{"api_key":"` and 9 MiB of `a`
- **THEN** each call returns one line of at most 500 characters ending with `...(truncated)`, does not
  throw, and the result does not contain a run of `a` longer than the bound

### Requirement: Kept AI warnings and errors have bounded text and keep their signal
An AI-written `warnings[]` or `errors[]` entry that is kept (well-formed, and not dropped as
service-owned) SHALL reach the caller with its `message` bounded by the text bound and its `reason`
and `code` capped by the identifier bound. An entry that the rule leaves unchanged (text within the bound with no whitespace to collapse and
nothing to redact, identifiers within their bound) SHALL be returned as the same entry, and an array
in which nothing is malformed and no entry changed SHALL be returned as the same array. An entry's `httpStatus` and the set of entries that are kept SHALL NOT
change.

#### Scenario: A legitimate semantic-reasoning warning still reaches the caller
- **WHEN** the AI resolves an intent and writes a warning with reason `AI_SEMANTICALLY_REASONED` and a
  message of 267 characters naming eight reasoned terms
- **THEN** the result's `warnings` contain that entry with the same reason, code, `httpStatus` and
  message

#### Scenario: An over-long AI warning message is bounded
- **WHEN** the AI writes a warning with reason `AI_SEMANTICALLY_REASONED` and a message of 5000
  characters
- **THEN** the result's `warnings` contain the entry with reason `AI_SEMANTICALLY_REASONED` and a
  message of at most 500 characters, and no part of the message beyond the bound

#### Scenario: An over-long AI reason and code are capped
- **WHEN** the AI writes a warning whose `reason` and `code` are each 5000 characters
- **THEN** the entry the caller sees has a `reason` and a `code` of at most 64 characters

#### Scenario: AI errors are bounded the same way
- **WHEN** both paths fail and the AI's `errors[]` entry has a message of 5000 characters
- **THEN** the result's `errors` contain the entry with a message of at most 500 characters

#### Scenario: Nothing to cut leaves the same objects
- **WHEN** every AI warning and error is well-formed, within both bounds, and has no whitespace to
  collapse and nothing to redact
- **THEN** the sanitised `warnings` and `errors` are the same arrays, holding the same entry objects,
  as the AI produced

### Requirement: A bound never turns an AI reason into a reason the service owns
No bound applied to an AI-written `reason` or `code` SHALL trim, collapse or otherwise rewrite it, and
a value cut to the identifier bound SHALL never be equal to a reason the service writes itself. The
identifier bound SHALL therefore be greater than the length of every reason the service owns. A
lookalike reason SHALL still be treated as the AI's own text: it SHALL NOT gate dispatch, SHALL NOT
suppress a warning the service computes, and SHALL NOT be dropped as service-owned.

#### Scenario: A reason with surrounding whitespace stays inert
- **WHEN** the AI writes a warning with reason `"LOCATION_NOT_GROUNDED "` (trailing space) on an
  otherwise ready result
- **THEN** the result's `warnings` contain the entry with that exact reason, and the result is still
  dispatch-ready

#### Scenario: A lookalike does not suppress the service's own warning
- **WHEN** the AI writes a warning with reason `" AI_ONLY_UNCORROBORATED"` and the AI path alone
  resolved a write that nothing corroborates
- **THEN** the result carries the service's own `AI_ONLY_UNCORROBORATED` warning and dispatch is
  withheld

#### Scenario: A long reason that starts with a service-owned name is not equal to it
- **WHEN** the AI writes a warning whose reason is `AI_ONLY_UNCORROBORATED` followed by 200 spaces
- **THEN** the reason the caller sees is 64 characters, is not equal to `AI_ONLY_UNCORROBORATED`, and
  gates nothing

#### Scenario: The identifier bound exceeds every service-owned reason
- **WHEN** the lengths of all service-owned warning reasons are compared with the identifier bound
- **THEN** the identifier bound is greater than every one of them

### Requirement: The malformed-entries log carries no AI-written value
When an AI-written `warnings` or `errors` value is dropped as malformed, the log line SHALL carry the
field name, how many entries were dropped, and for each dropped entry (at most a fixed number) a
description made only of the kind of value it was and the names of the required fields it lacked or
had the wrong type for. It SHALL NOT carry any dropped value or any part of one. When the whole value
is not an array, the line SHALL carry the kind of value received and no part of it. The log message
text SHALL still say `malformed warnings` or `malformed errors`. The line SHALL NOT carry both a
`reason` and a `dropped` key.

#### Scenario: A dropped entry is described, not printed
- **WHEN** the AI writes the `warnings` entry
  `{ "code": "VALIDATION_WARNING", "message": "CANARY-239" }` with no `reason` and no `httpStatus`
- **THEN** a log line says `malformed warnings`, carries the field name, a count of 1 and a description
  naming `reason` and `httpStatus` as missing, and no logged call anywhere in the request contains
  `CANARY-239`

#### Scenario: A value that is not an array is described by kind only
- **WHEN** the AI writes `"warnings": "CANARY-239"`
- **THEN** a log line says `malformed warnings`, carries the kind `string`, and no logged call
  contains `CANARY-239`

#### Scenario: The number of descriptions is bounded
- **WHEN** the AI writes 1000 malformed `errors` entries
- **THEN** the log line carries a count of 1000 and no more than the fixed number of descriptions

### Requirement: An AI-path failure keeps the provider's text, bounded
When the AI path fails and the deterministic result is returned with an `AI_PATH_FAILED` warning, the
warning's message SHALL still name what the provider reported, bounded by the text bound, so a
credential or quota outage stays visible. A message that begins with the provider's own words SHALL
keep them as its first words after a cut (an `Error during investigation` prefix SHALL survive,
because the integration workflow's rerun check searches the log for it). The Error handed to the
logger for that failure SHALL carry a message bounded the same way and the original error name and, when the original's stack
begins with its own name and message, the original stack frames that follow them, provided every line after that header is shaped like a stack
frame (so no free-form message text; a message made only of frame-shaped lines that was shortened after its
stack was read is the one accepted exception, design D4b);
when it does not begin that way, no frames. An oversized provider message (9 MiB or more) SHALL NOT make
the request fail. The
`code`, `reason` and `httpStatus` of the warning SHALL NOT change, and the result SHALL still be the
deterministic result.

#### Scenario: A short provider failure is named
- **WHEN** the AI tool loop rejects with the message `403 unauthorized: not authorized to use this
  Copilot feature`
- **THEN** the result carries an `AI_PATH_FAILED` warning whose message contains that text, and the
  deterministic result is returned

#### Scenario: A long provider failure is bounded and keeps its prefix
- **WHEN** the tool loop returns a failed result whose final message is `Error during investigation: `
  followed by 5000 characters
- **THEN** the `AI_PATH_FAILED` warning's provider text is at most 500 characters, still begins with
  `Error during investigation`, and the message around it is unchanged

#### Scenario: The logged Error is bounded
- **WHEN** the tool loop rejects with an Error whose message is 5000 characters
- **THEN** the Error given to the logger has a message of at most 500 characters and the original
  error name, and no logged value contains the 5000-character text

#### Scenario: A rejection that is not an Error is handled
- **WHEN** the tool loop rejects with the string `CANARY-239` repeated to 5000 characters
- **THEN** the `AI_PATH_FAILED` message and the logged Error are bounded, and nothing throws

#### Scenario: An empty provider message falls back
- **WHEN** the tool loop rejects with an Error whose message is empty
- **THEN** the `AI_PATH_FAILED` message reads `AI resolution failed (unknown error); ...`

#### Scenario: An oversized provider message does not fail the request
- **WHEN** the tool loop returns a failed result whose final message is `Error during investigation: `
  followed by `{"api_key":"` and 9 MiB of `a`
- **THEN** the request completes with the deterministic result and an `AI_PATH_FAILED` warning whose
  provider text is at most 500 characters, and does not fail

#### Scenario: The frames of the original error are kept, its message is not
- **WHEN** the tool loop rejects with an Error whose message is 5000 characters and whose stack has frames
- **THEN** the Error given to the logger has the bounded message and the original `at ...` lines, and no
  logged value contains the 5000-character text

#### Scenario: A hostile multi-line message cannot smuggle its tail in as frames
- **WHEN** the tool loop rejects with an Error whose message is `first line` then a new line then
  `    at evil (CANARY-239)` then 5000 characters (the hostile line lies inside the text bound)
- **THEN** the frames the logged Error carries are exactly the original frames and hold neither `evil`
  nor `CANARY-239`; the bounded message itself, which keeps the start of the text by design, may contain
  them

#### Scenario: A hostile line past the bound appears nowhere
- **WHEN** the tool loop rejects with an Error whose message is 5000 characters of filler followed by a
  new line and `    at evil (CANARY-239)`
- **THEN** no logged value contains `CANARY-239`, and the frames the logged Error carries are exactly the
  original frames

#### Scenario: A message shortened after construction carries no tail through the stack
- **WHEN** the tool loop rejects with an Error whose `message` was replaced, after it was created, by a
  prefix of the original message
- **THEN** the frames the logged Error carries are none, and no logged value contains the original
  message's tail

#### Scenario: A message shortened after its stack was read carries no tail through the stack
- **WHEN** the tool loop rejects with a real `new Error('line1\nSECRET-TAIL-239')` whose `stack` was read
  and whose `message` was then replaced by `line1`
- **THEN** the frames the logged Error carries are none, and no logged value contains `SECRET-TAIL-239`

#### Scenario: Text that is not shaped like a frame is never kept as frames
- **WHEN** the tool loop rejects with an Error whose stack is its header, then a new line, then
  `Caused by: api_key=S3cretPw`, then genuine `    at` lines
- **THEN** the frames the logged Error carries are none, and no logged value contains `S3cretPw`

#### Scenario: A real error keeps its real frames
- **WHEN** the tool loop rejects with a real `new Error('boom')`
- **THEN** the frames the logged Error carries include the name of the file that raised it

#### Scenario: Frames are dropped when they cannot be told from the message
- **WHEN** the tool loop rejects with an Error whose `name` was changed after it was created, or whose
  `stack` is not a string
- **THEN** the Error given to the logger carries the bounded message and no frames from the original

### Requirement: The retry wrapper's log lines carry bounded provider text
The log lines written each time a failed AI tool-loop call is retried SHALL carry the provider's text
bounded by the text bound, whether the failure was a rejection or a failed result with a retryable status.
The retry number, the attempt limit, the status code and the request id SHALL still be logged, and what
the wrapper returns or throws SHALL NOT change, except that a rejection that cannot be converted to text
is retried like any other rejection (before, converting it made the wrapper throw a `TypeError` on the
first attempt, without retrying), and a rejection carrying 9 MiB or more of text no longer makes the
wrapper throw instead of retrying. Every caller of the wrapper, including the knowledge
answer path, gets the same bounded lines.

#### Scenario: A rejection's retry line is bounded
- **WHEN** the tool loop rejects with an Error whose message is 5000 characters and the wrapper retries
- **THEN** the retry line carries the request id, the attempt number, the attempt limit and a message of
  at most 500 characters, and no logged value contains the 5000-character text

#### Scenario: A retryable failed result's retry line is bounded
- **WHEN** the tool loop returns a failed result with status code 429 and a final message of 5000
  characters, and the wrapper retries
- **THEN** the retry line carries the status code and a final message of at most 500 characters

#### Scenario: A short provider message is logged as written
- **WHEN** the tool loop rejects with `Forbidden` and the wrapper retries
- **THEN** the retry line carries `Forbidden`

#### Scenario: The wrapper's outcome is unchanged
- **WHEN** every attempt fails with a 5000-character message
- **THEN** the wrapper still throws the last rejection, or returns the last failed result, with its
  original text

#### Scenario: A rejection that cannot be turned into text is retried
- **WHEN** the tool loop rejects, on the first attempt, with an object that has no prototype and then
  succeeds on the second
- **THEN** the retry line carries `[unprintable error]` and the wrapper returns the second attempt's
  result

#### Scenario: A rejection carrying 9 MiB of credential-shaped text is retried
- **WHEN** the tool loop rejects, on the first attempt, with an Error whose message is `token="` followed
  by 9 MiB of `a`, and then succeeds on the second
- **THEN** the retry line carries at most 500 characters and the wrapper returns the second attempt's
  result

### Requirement: AI-written failure reasons are logged as service-written names
The log lines that report the AI's failure reasons while merging the AI and deterministic results
SHALL carry only reasons that belong to the closed set of reasons the service names for an AI failure,
each at most once, plus a count of the reasons that did not belong. They SHALL NOT carry any other
AI-written reason or part of one.

#### Scenario: Known reasons are logged by name
- **WHEN** both paths fail and the AI's errors carry the reasons `CONFIDENCE_TOO_LOW` and
  `CONFIDENCE_TOO_LOW` and `SOME_NEW_REASON`
- **THEN** the log line carries `CONFIDENCE_TOO_LOW` once and an unrecognised count of 1, and does not
  contain `SOME_NEW_REASON`

#### Scenario: A hostile reason is not logged
- **WHEN** the AI's error carries the reason `CANARY-239` repeated to 5000 characters
- **THEN** no logged call contains `CANARY-239`

#### Scenario: The number of logged reasons is bounded
- **WHEN** the AI writes 1000 errors with the reason `PARSE_FAILURE`
- **THEN** the log line carries `PARSE_FAILURE` once

### Requirement: The domain-ambiguity warning names a bounded number of bounded services
The `DOMAIN_AMBIGUITY_DIVERGENCE` warning message SHALL name each contested service type and the
service type the other path resolved to with each bounded by the identifier bound and as one line, SHALL
name at most five contested service types, and SHALL say how many more there were. The rest of the
message, including the dispatch-withheld sentence, SHALL NOT change, and a short service type SHALL
appear exactly as before.

#### Scenario: Short service types appear as before
- **WHEN** the AI flags the competing services `fixed-broadband` and `mobile-broadband` and the
  deterministic path resolved confidently to `mobile-broadband`
- **THEN** the message names `fixed-broadband, mobile-broadband` and `"mobile-broadband"`, and ends
  with the dispatch-withheld sentence

#### Scenario: Many candidates are capped
- **WHEN** the AI flags 1000 competing services
- **THEN** the message names five of them followed by `and 995 more`

#### Scenario: A hostile candidate name is bounded
- **WHEN** one AI candidate's service type is 5000 characters with a newline
- **THEN** the name in the message is one line of at most 64 characters

#### Scenario: A hostile confident service type is bounded
- **WHEN** the AI resolved confidently and its service type is 5000 characters
- **THEN** the service type the message quotes is at most 64 characters

#### Scenario: No candidate keeps the fallback
- **WHEN** the ambiguous side has no usable candidate
- **THEN** the message names `a competing service`

### Requirement: Nothing else in the result or the tool contract changes
The bounds SHALL NOT change the `resolveIntent` input or output schemas, the REST paths, the shape of
any warning or error (`code`, `reason`, `message`, `httpStatus`), the set of warnings and errors a
result carries, or any dispatch decision. A result whose AI text already fits the bounds SHALL be
identical to the result before this change, apart from the whitespace and credential-redaction rules
above.

#### Scenario: A result with in-bound AI text is unchanged
- **WHEN** an intent resolves with an AI warning of 80 characters and no provider failure
- **THEN** the result is deeply equal to the result produced before the bounds existed
