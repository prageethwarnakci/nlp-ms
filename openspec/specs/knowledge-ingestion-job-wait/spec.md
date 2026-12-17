# knowledge-ingestion-job-wait Specification

## Purpose
Defines how the knowledge ingestion job waits for its Kubernetes Job, so a slow Job is not reported
as a failed ingest, a failed Job is reported quickly, and no limit in the plugin or its client ends
the wait before the configured time.

## Requirements

### Requirement: The ingestion Job is waited on for the configured time
After it submits the ingestion Job, the ingestion job runner SHALL wait for the Job by polling its
conditions with short plugin calls, one `kubectl get job/<name>` per poll interval, until the Job
reports the `Complete` condition, reports the `Failed` condition, or the configured timeout has
elapsed. The timeout is `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` (600 when unset) and the poll
interval is `KNOWLEDGE_INGESTION_JOB_POLL_MS` (5000 when unset), both measured from the first poll.
A Job that reports `Complete` at any time within the timeout SHALL be reported as complete, however
long it took. Each status query SHALL run without `--request-timeout`, because a non-zero value makes
kubectl in the plugin pod ignore its in-cluster configuration and fail every query. The bound on one
query is therefore the 30 second process limit of the plugin, which ends a query that hangs and is far
below the plugin's other limits, so that none of the limits that apply to one plugin call ends the
wait. The deadline is checked before each poll, so the wait can overrun the configured timeout by at
most one poll interval plus that 30 second limit; the pod-diagnostic calls that precede a timeout
error (`kubectl get pods`, then `kubectl_logs`, each a plugin call with the same 30 second limit) can
add up to two more such limits, and the deletion of the Job that follows them (the requirement "A Job
whose wait ended without a result is deleted"), a plugin call with the same limit, up to one more, so
at the defaults and only when the API server answers slowly the error can follow the timeout by up to
125 seconds.

#### Scenario: A slow Job still succeeds
- **WHEN** the Job reports `Complete` 90 seconds after it was submitted and the timeout is 600
- **THEN** the ingest call reports success, where a single 30 second process limit reported
  `INGEST_ERROR`

#### Scenario: Polling continues while the Job has no terminal condition
- **WHEN** the Job reports no condition with status `True` on the first four polls and `Complete`
  on the fifth
- **THEN** exactly five status queries are made, the fifth ends the wait, and the pod lookup and log
  read follow as before

#### Scenario: Each poll is one short status query
- **WHEN** the runner polls
- **THEN** it invokes the `kubectl_exec_command` plugin tool with `get job/<name> -n <namespace>
  -o jsonpath={.status.conditions[?(@.status=="True")].type}` and neither a `--request-timeout` nor a
  `--timeout` flag, and it makes no `kubectl wait` call

#### Scenario: A hung status query is ended by the plugin's process limit
- **WHEN** the API server does not answer a status query
- **THEN** the plugin's 30 second process limit ends the query, the query fails, and the wait ends as
  described in the requirement "A status query that fails ends the wait"

### Requirement: A failed Job ends the wait at once
When a poll shows the `Failed` condition, the runner SHALL stop polling and fail the ingest with an
error that starts with `Knowledge ingestion job did not complete`, carries the pod diagnostics
(the requirement "The failed-pod diagnostics carry the worker's result, never its log lines"), and says that the Job reported the `Failed` condition. The failure SHALL be reported
at the first successful poll after the Job fails, which is normally within one poll interval of the Job failing and, at worst, when the API server answers slowly (a status query is already in flight at that moment and every query takes up to the 30 second process limit), within two query limits plus one poll interval (65 seconds at the default interval) before the runner
starts the two pod-diagnostic calls, each of which can take up to the same 30 second limit, so the
error follows the failure by at most 125 seconds at the default interval, not when the
timeout elapses. A query that fails instead ends the wait as a query error, as the requirement "A
status query that fails ends the wait" says.

#### Scenario: A crashed Job is reported on the next poll
- **WHEN** the Job reports `Failed` on the third poll with the timeout at 600
- **THEN** no fourth status query is made and the ingest fails with `INGEST_ERROR` whose message
  starts with `Knowledge ingestion job did not complete`, includes the pod summary, and names the
  `Failed` condition

#### Scenario: A failure that appears while a query is in flight
- **WHEN** the Job fails while a status query that started before the failure is still running, that
  query returns the pre-failure (empty) state after 29 seconds, the next query reports `Failed`, and
  the poll interval is 5 seconds
- **THEN** the next query starts 5 seconds later (34 seconds in all), exactly two queries are made,
  and the ingest fails with the `Failed` message, not when the timeout elapses; with every query at the
  30 second limit the same sequence takes 65 seconds before the diagnostics (125 seconds with them),
  the bound stated above

### Requirement: A Job that does not finish in time fails with diagnostics
When the timeout elapses before the Job reports `Complete` or `Failed`, the runner SHALL fail the
ingest with an error that starts with `Knowledge ingestion job did not complete`, carries the
pod diagnostics (the requirement "The failed-pod diagnostics carry the worker's result, never its log lines"), and states the timeout that elapsed.

#### Scenario: Timeout
- **WHEN** the Job never reports a terminal condition and the timeout is 42 seconds
- **THEN** the ingest fails with `INGEST_ERROR` whose message starts with `Knowledge ingestion job did
  not complete`, includes the pod summary, and says it timed out after 42 seconds

### Requirement: The failed-pod diagnostics carry the worker's result, never its log lines
When the runner fails an ingest because the Job reported the `Failed` condition, the timeout elapsed, or a status query returned a kubectl error, the message of the error it throws SHALL carry diagnostics made of the Job's pods with their phases (`pods: <name>=<phase> ...`) and, when one of them failed with a result, that result. (For the kubectl error, `manageKnowledge` answers its caller a fixed text naming the requestId, as the requirement "A status query that fails ends the wait" says; the diagnostics are then in the server log only.) The runner SHALL pick the first pod of the Job's listing whose phase is `Failed` and read the last 50 lines of its log, plus one line of context (the log is read with `--tail=51`, and the 51st line from the end is never logged). It SHALL treat the last non-empty line as the worker's result only when that line is a JSON object whose `success` is `false` and whose `error.message` is a non-empty string. The diagnostics then read `pods: <summary>; <pod> result: <message>`, where `<message>` is the worker's text on one line, with credential-shaped values redacted, and cut to at most 500 characters, truncation marker included. In every other case the diagnostics read `pods: <summary>` and nothing more: the last line is not JSON (a stack trace of a worker that crashed before it printed a result, or a log line), it is JSON that is not a failure result, the result has no usable message, the log is empty, or the log could not be read. The message SHALL NOT carry any other line or text of the pod's log.

The runner SHALL write the log it read to the server log, and only there: one warning that carries the request id, the Job name, the namespace and the pod name, and the 50 lines on one line, with credential-shaped values redacted. A tail longer than 4000 characters SHALL be cut to its last 4000 characters, truncation marker included, so that the end of the log, where the worker's result or the first line of its stack trace is, is the part kept. Before the redaction, a tail longer than 1 MiB (1,048,576 characters, the most the redaction reads without cutting the text itself) SHALL be reduced to its last whole lines that fit in 1 MiB (the lines and the line breaks between them total at most 1,048,576 characters), so that a very large log does not lose its end to the redaction's own cut at 1 MiB and no credential written on one line is cut in half; a final line longer than 1 MiB contributes no text, and the logged tail is then the truncation marker alone. A credential whose key and value are on different lines is redacted whole whenever both lines are in the text the redaction is given. The text starts at a line boundary, and that boundary can fall between a key and its value: at the start of the 50-line window (for a log of any size) or at the cut at 1 MiB. So the runner SHALL read the last 51 lines of the log, not 50: the 51st line from the end is context that is never logged, and so is the last line before a cut at 1 MiB. While that context line, with the lines dropped after it, leaves a credential open at its end (a credential key and its separator, a credential key whose separator starts the next line, an authorization scheme, or an unterminated quote of a credential's value), the runner SHALL drop the next line of the logged text, so that a value whose key is outside the logged text is not logged as written; a harmless context line drops nothing, and the first logged line stays. The runner SHALL NOT drop the last line of the log (the worker's result, or the end of a stack): at most one line less than the logged text has is dropped, so the logged tail is never the truncation marker alone for that reason. The 51st line is for the logged warning only: the result the caller's message is read from, and the check that the log is empty, SHALL use the last 50 lines. That is best effort, and it reaches the server log only, never a caller: the context is one line, so a credential written on three or more lines whose key is before the context line, a key and its value separated by a blank context line, a value that is the only line left (the last line is never dropped, so the last line alone after a full drop, or the single line that fits the 1 MiB cut, is logged as written), a quoted value that opened more than 1 MiB before the end of the context line (only its last 1 MiB is judged), and a secret in a shape the redaction does not know, are not caught, and a context line that merely ends in a credential word costs the next line; and a quoted value ends where another credential begins (the redaction no longer pairs an unterminated quote with the opening quote of the credential after it), so a credential written on one line after an unterminated quote INSIDE the logged lines is redacted. The redaction SHALL see the whole of a tail of at most 1 MiB, so that a credential whose key and value are on different lines (a quoted value with a real line break, or `key:` at the end of one line and the value on the next) and both in the tail, is redacted whole, and the redaction SHALL NOT cut the text it is given at an output bound of its own, even when it makes the text longer (a short `?a` becomes `?***`). A logged tail that lost lines to the 1 MiB reduction, or whose first lines were dropped because they follow an open credential, begins with the truncation marker even when what is left is at most 4000 characters, so that a reader can tell lines were dropped; a tail that lost nothing, and one that only lost the context line, carries no marker. Building the diagnostics SHALL NOT throw and SHALL NOT change the error being reported: a log that cannot be read, a line that cannot be parsed, or a server log write that fails leaves the error with the same prefix, pod summary and closing text, and at most without the worker's result.

#### Scenario: The worker's result reaches the caller
- **WHEN** the Job reports `Failed` and the failed pod's log ends with `{"success":false,"error":{"message":"Document body is empty after stripping frontmatter — nothing to ingest"}}`
- **THEN** the ingest fails with `INGEST_ERROR` whose message is `Knowledge ingestion job did not complete (pods: <summary>; <pod> result: Document body is empty after stripping frontmatter — nothing to ingest): the Job reported the Failed condition`

#### Scenario: No log line reaches the caller
- **WHEN** the failed pod's log holds `[2026-12-06T10:00:00.000Z] INFO [KnowledgeIngestWorker] Starting document ingestion {"requestId":"req-1","uri":"docs:a.md"}` before the result line
- **THEN** the message contains neither that line nor any part of it (no timestamp, no component name, no `Starting document ingestion`, no request details), only the result's message

#### Scenario: A worker that crashed before it printed a result
- **WHEN** the Job reports `Failed` and the failed pod's log ends with a stack frame such as `    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`
- **THEN** the message is `Knowledge ingestion job did not complete (pods: <summary>): the Job reported the Failed condition`, with no text of the log

#### Scenario: A last line that is JSON but not a failure result
- **WHEN** the last non-empty line is `{"success":true}`, or `{"success":false}`, or `{"success":false,"error":{"message":""}}`, or `{"success":false,"error":{"message":"   "}}` (only whitespace), or `{"success":false,"error":{"message":42}}`, or a JSON array or string
- **THEN** the message carries `pods: <summary>` only

#### Scenario: A long or credential-shaped result message is bounded and redacted
- **WHEN** the result's message is 2000 characters long, or contains `token=abc123secret` or `https://user:pass@host/path?key=value`
- **THEN** the text after `result:` is at most 500 characters including its truncation marker, holds none of `abc123secret`, `user:pass` or `key=value`, and is on one line

#### Scenario: The log cannot be read, or is empty
- **WHEN** the log read fails (the plugin call fails, is rejected, or returns a nested failure) or returns no text
- **THEN** the message carries `pods: <summary>` only, no warning with a log tail is written, and the ingest fails with the same prefix and closing text

#### Scenario: The log tail goes to the server log only
- **WHEN** the Job reports `Failed` and its failed pod's log has 50 lines
- **THEN** one warning is logged with the request id, the Job name, the namespace, the pod name and the lines on one line, at most 4000 characters, redacted, and the message the caller receives holds none of those lines

#### Scenario: A long tail keeps its end
- **WHEN** the failed pod's 50 lines are longer than 4000 characters (long plugin-discovery lines first) and end with the worker's result line, or with the first lines of a stack trace
- **THEN** the logged tail is at most 4000 characters, begins with a truncation marker and ends with that result line (or those stack lines), so the cause of the failure is in the server log

#### Scenario: A tail of more than 1 MiB keeps its real end
- **WHEN** the failed pod's 50 lines total more than 1 MiB (a very long record first, holding a URL with user info that a 1 MiB cut of the raw text would split) and end with the worker's result line
- **THEN** the logged tail is at most 4000 characters, begins with a truncation marker, ends with that result line, and holds no part of the very long record or of its credential

#### Scenario: A credential that spans lines in a tail of up to 1 MiB is redacted whole
- **WHEN** the failed pod's log is longer than 64 KiB but at most 1 MiB, its first line is longer than 64 KiB and ends with `token="prefix`, and the next line is `secret-suffix"`, followed by the worker's result line
- **THEN** the logged tail holds no part of `prefix` or `secret-suffix`, shows the credential redacted as `token="***"`, and ends with the result line

#### Scenario: A credential whose key is on a kept line is redacted whole after the cut
- **WHEN** the failed pod's log is a little over 1 MiB so that the cut drops only its first line, the second line is `db password:`, the third line is `<value>`, it continues with whitespace-heavy lines and ends with the worker's result line
- **THEN** the logged tail shows `password: ***`, does not hold `<value>`, begins with a truncation marker and ends with the result line

#### Scenario: A credential whose key is the context line is not logged as written
- **WHEN** the failed pod's log has 51 lines, its first line is `db password:` (or `token="prefix`, or `Authorization: Bearer`), its second line is `<value>` (or `secret-suffix"`, or `<token>`), and it ends with the worker's result line
- **THEN** the logged tail holds neither the first nor the second line, begins with a truncation marker and ends with the result line; the same for a log over 1 MiB whose cut drops the first line and keeps the second

#### Scenario: A key whose separator is on the next line is not logged as written
- **WHEN** the failed pod's log has 51 lines, its first line is `db password` (or `"password"`, or `token`), its second line is `: <value>` (or `: "<value>"`, or `= <value>`), and it ends with the worker's result line
- **THEN** the logged tail holds neither the first nor the second line; the same for a log over 1 MiB whose cut drops the first line and keeps the second

#### Scenario: The result line is never dropped
- **WHEN** the failed pod's log has 51 lines, every one of the first 50 ends in a key (`step 1 password:`), and the last is the worker's result line
- **THEN** the logged tail is the truncation marker followed by the result line

#### Scenario: The context line never reaches the caller
- **WHEN** the failed pod's log is the worker's failure result followed by 50 blank lines (51 lines)
- **THEN** the message carries `pods: <summary>` only and no tail warning is written, as for the last 50 lines alone

#### Scenario: A harmless context line drops nothing
- **WHEN** the failed pod's log has 51 lines and its first line is a harmless complete line
- **THEN** the logged tail starts with the second line, with no marker, and the first line is not in it

#### Scenario: A tail that the redaction makes longer keeps its end
- **WHEN** the failed pod's log is about 900,000 characters of short query-string shapes such as `?a ` (which the redaction lengthens) followed by the worker's result line
- **THEN** the logged tail is at most 4000 characters, begins with a truncation marker and ends with the result line

#### Scenario: A quote left open by one line does not hide the next credential
- **WHEN** the failed pod's log has 50 lines and two of them are `token="zzz` and `password="S9ONELINE"`
- **THEN** the logged tail holds neither `zzz` nor `S9ONELINE`: each credential is redacted, as `token="***" password="***"`

#### Scenario: A window that starts inside a quoted value drops the lines that follow an open quote
- **WHEN** the context line is `api_key="aaa`, and the logged lines begin with `token="zzz` and `password="P2ONELINESECRET7"`
- **THEN** the first two logged lines are dropped (the text before them leaves a quote open), the tail begins with the truncation marker, and neither `zzz` nor `P2ONELINESECRET7` is in it

#### Scenario: A final line longer than 1 MiB
- **WHEN** the failed pod's last line alone is longer than 1 MiB
- **THEN** the logged tail is the truncation marker alone, the warning is still written, and the message the caller receives is built by the same rules as before

#### Scenario: A failing server log write does not change the error
- **WHEN** the logger throws while the warning is written
- **THEN** the ingest still fails with the error it would have thrown otherwise: the same prefix, pod summary and closing text

#### Scenario: A timed-out Job with a failed attempt
- **WHEN** the timeout elapses while the Job's first pod is `Failed` and its second is `Running`, and the failed pod's log ends with a failure result
- **THEN** the message is `Knowledge ingestion job did not complete (pods: <first>=Failed <second>=Running; <first> result: <message>): timed out after <n>s`, built by the same rules, and the Job is deleted afterwards as before

### Requirement: A status query that fails ends the wait
When a status query fails, whether kubectl returns an error (the Job is not found, access is
denied) or the plugin call itself fails, the runner SHALL stop polling at once and fail the ingest
with that error, and SHALL NOT retry the query. For a kubectl error the message carries the
`Knowledge ingestion job did not complete` prefix and the pod diagnostics; when the plugin call itself
fails or is rejected the plugin's own message is passed through unchanged, as the single wait did.
That is the error the runner throws. Because it carries kubectl's or the plugin's text, the Job-mode
ingest logs it and answers its caller a fixed message naming the requestId (GitHub issue #385); the
runner's own messages (a Job that reported `Failed` or timed out, with the pod diagnostics) still
reach the caller unchanged.

#### Scenario: The Job cannot be read
- **WHEN** the first status query returns a nested failure such as `Error from server (NotFound)`
- **THEN** no second query is made and the ingest fails with that error text

#### Scenario: The plugin call itself fails
- **WHEN** the first status query is answered with a plugin-level failure (the call returns
  `success: false` with a message, or the call is rejected)
- **THEN** no second query is made and the ingest fails with the plugin's message unchanged, without
  the `Knowledge ingestion job did not complete` prefix and without pod diagnostics

### Requirement: Unusable configuration falls back to the defaults
When `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` is not a finite number greater than zero, the runner
SHALL use 600. When `KNOWLEDGE_INGESTION_JOB_POLL_MS` is not a finite number greater than zero, the
runner SHALL use 5000.

#### Scenario: A bad timeout value
- **WHEN** `KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS` is `abc`, `0` or `-5`
- **THEN** the runner waits up to 600 seconds, where the single wait passed `--timeout=NaNs` or a
  nonpositive value to kubectl

### Requirement: A Job whose wait ended without a result is deleted
When the wait for the ingestion Job ends because the timeout elapsed, or because a status query failed (whether kubectl returned an error or the plugin call itself failed or was rejected), the runner SHALL delete the Job, in the Job's namespace, before it throws, so that a Job that is still running can no longer write to the knowledge base after the caller has received an error. The delete SHALL be a `kubectl delete` of `job/<name>` that ignores a Job that is not found and does not wait for the deletion to finish, invoked through the same plugin tool as the status queries, and without a `--request-timeout` or `--timeout` flag. The delete SHALL run after the existing pod diagnostics have been collected, so the error message the caller receives is the same as it was before this requirement.

The runner SHALL NOT delete the Job when it reports the `Failed` condition, because a Job in that state has stopped and cannot write, and its pods and their logs stay available for the Job's existing 300 second retention. The runner SHALL NOT delete the Job when it reports `Complete`, or after any later step of a completed Job (pod lookup, log read, result parsing).

#### Scenario: A timed-out Job is deleted
- **WHEN** the Job never reports a terminal condition and the timeout elapses
- **THEN** the runner issues one `kubectl delete job/<name> -n <namespace>` that ignores a missing Job and does not wait, and then fails the ingest with the same `Knowledge ingestion job did not complete` message, pod summary and timeout text as before

#### Scenario: A failed status query deletes the Job
- **WHEN** a status query fails, either with a kubectl error or because the plugin call itself fails or is rejected
- **THEN** the runner issues the same delete before it throws, and the thrown message is the same one the requirement "A status query that fails ends the wait" describes

#### Scenario: A Job that reported Failed is left in place
- **WHEN** a poll shows the `Failed` condition
- **THEN** the runner makes no delete call and fails the ingest as the requirement "A failed Job ends the wait at once" describes

#### Scenario: A Job that completes is never deleted
- **WHEN** the Job reports `Complete` and the ingest returns its result
- **THEN** no delete call is made

### Requirement: A failed cancellation never replaces the original error
Deleting the Job is best-effort. When the delete call fails (the plugin call returns `success: false`, the call returns a nested kubectl failure, or the call is rejected), the runner SHALL log a warning that carries the request id, the Job name and the namespace, and SHALL still throw the error that ended the wait, with its message unchanged. A failed delete SHALL NOT add text to that message, change its prefix, or end the wait a second time.

#### Scenario: The delete returns a failure
- **WHEN** the wait times out and the delete call returns `success: false`, or a nested `{ success: false }` result, or is rejected
- **THEN** a warning naming the request id, the Job name and the namespace is logged, and the ingest fails with exactly the timeout error it would have thrown if the delete had succeeded

#### Scenario: The delete fails after a failed status query
- **WHEN** a status query fails with a plugin-level message and the delete call also fails
- **THEN** the ingest fails with the plugin's message unchanged, and the failed delete only appears in the log

### Requirement: The ingestion worker stops at once when its pod is told to terminate
When the ingestion worker process receives `SIGTERM`, which Kubernetes sends when the Job or its pod is deleted, it SHALL exit at once with code 143 (128 plus the signal number), without finishing the document it is ingesting, instead of continuing to run until the pod's termination grace period ends and the container is killed. A worker that is not signalled SHALL behave as before: it ingests one document, prints its result line and exits with the result's status.

#### Scenario: A deleted Job's worker stops writing
- **WHEN** the worker is part-way through ingesting a document and receives `SIGTERM`
- **THEN** the process exits at once with code 143, and stores no further chunk after the signal

#### Scenario: An unsignalled worker is unaffected
- **WHEN** the worker is never sent `SIGTERM`
- **THEN** it ingests the document, writes its result line to standard output and exits with code 0 on success or 1 on failure, as before

### Requirement: A controlled conflict result completes the Job and reaches the caller with its code
When the ingestion worker's result is a failure whose error carries the code `INGEST_VERSION_CONFLICT` or `INGEST_SUPERSEDED`, the worker SHALL print that result as its one JSON result line and end with exit status 0, so the Job reports `Complete` and the Job controller does not run the ingest a second time. Every other failed result SHALL still end the worker with exit status 1, as before. When the runner parses a result line that is a failure carrying one of those two codes, it SHALL throw an error that carries the `code` and the conflict payload of the requirement "Conflict outcomes are reported as HTTP 409 by the REST API" (capability `knowledge-ingest-concurrency`), built from the result by the same function that builds it for direct mode, and SHALL NOT wrap it as a failure to parse the Job output. `manageKnowledge` SHALL return that error as its error payload with the same `code` and details that direct mode returns, so the REST API answers with HTTP 409 for both modes. A failure result without one of the two codes SHALL be reported as the worker's own failure: a `KnowledgeIngestionJobError` (not a conflict error) whose message is `Knowledge ingestion job failed: <message>`, or `Knowledge ingestion job failed` when the result has no usable message. `<message>` SHALL be the worker's `error.message` as one line of at most 500 characters with credential-shaped values redacted, the same bound and redaction as the worker message in the diagnostics of a `Failed` Job. The message of the conflict error the runner throws, and the `message` of the payload `manageKnowledge` returns, SHALL be the fixed text of the code and SHALL NOT contain any text of the worker's result, so the worker's own message and every field of its error object that the payload does not list never reach the caller; the worker's own message stays in the Job's pod log. A last log line is the worker's own failure only when it is a JSON object whose `success` is `false`. The text `Failed to parse knowledge ingestion job output` SHALL be used for a last line that is not JSON, and for JSON that is neither an object with a truthy `success` nor an object with `success` of `false` (`{}`, an array, a stray log line, `success` of `null` or `0`). A truthy `success` that is not the boolean `true` (`"yes"`, `1`, `"false"`) is still read as a success, as it was before this change; the current worker always writes a real boolean.

#### Scenario: A superseded result in job mode reaches the caller as a 409
- **WHEN** the worker's ingest returns `INGEST_SUPERSEDED`
- **THEN** the worker prints the result and exits 0, the Job is `Complete`, and the caller receives the error with `code: INGEST_SUPERSEDED` and its details

#### Scenario: A lost claim in job mode is not retried by the Job controller
- **WHEN** the worker's ingest returns `INGEST_VERSION_CONFLICT`
- **THEN** the worker exits 0 and no second pod runs for that Job

#### Scenario: An ordinary failure still fails the Job
- **WHEN** the worker's ingest returns a failure with any other error
- **THEN** the worker prints the result and exits 1, and the runner's behavior for a `Failed` Job is unchanged

#### Scenario: A failure result without a conflict code is not given one
- **WHEN** the runner parses a failure result line whose error has no `code` or a different one
- **THEN** the thrown error is a `KnowledgeIngestionJobError`, not a conflict error, with no `code`

#### Scenario: A worker's own failure is not reported as a parse failure
- **WHEN** a `Complete` Job's last log line is `{"success":false,"error":{"message":"embedding failed"}}`
- **THEN** the ingest fails with the message `Knowledge ingestion job failed: embedding failed`, not `Failed to parse knowledge ingestion job output: embedding failed`

#### Scenario: A worker's failure message is bounded and redacted
- **WHEN** a `Complete` Job's result line is a failure whose `error.message` is over 500 characters, spans lines, or holds a credential-shaped value such as `https://user:<password>@host` or `Authorization: Bearer <token>`
- **THEN** the message the caller receives after `Knowledge ingestion job failed: ` is one line of at most 500 characters, ending in `...(truncated)` when it was cut, with the credential-shaped value replaced by `***`

#### Scenario: A last line that does not parse is still a parse failure
- **WHEN** a `Complete` Job's last log line is not valid JSON, or is JSON that is neither an object with a truthy `success` nor an object with `success` of `false` (`{}`, `[]`, `{"level":"info"}`, `{"success":null}`)
- **THEN** the ingest fails with a plain error whose message starts with `Failed to parse knowledge ingestion job output`, which the caller sees as the fixed text naming the `requestId`

#### Scenario: A conflict result's own message and extra fields do not reach the caller
- **WHEN** a `Complete` Job's result is a conflict failure whose `error.message` is long, spans lines or is credential-shaped, and whose error object carries a field the payload does not list
- **THEN** the thrown `KnowledgeIngestionConflictError` has the fixed message of its code and its details hold only the listed fields, and the `manageKnowledge` payload built from it holds neither the worker's message, nor the credential-shaped text, nor the extra field

### Requirement: The ingest Job's log carries its decisions and ends with its result
The knowledge-ingest Job worker SHALL log at level INFO, so that the ingest's info and warning
lines (among them a lost version claim, a refused cutover write, a read after a refusal that does
not count as an attempt, standing down, a cutover that lost every attempt, and the completed ingest
with its version) are in the Job's pod
log, and SHALL NOT log debug lines. It SHALL write every log line, of every level, to standard
output, in the order written, before its result line, and SHALL write no log line once the result
line is written, so that the result is the last line of the pod log, which the server reads as the
result. A crash before a result is still reported on standard error, as before.

#### Scenario: An ingest that logs decisions
- **WHEN** an ingest run by the worker logs an info line, a warning and an error, then returns its
  result
- **THEN** standard output holds those three lines in that order followed by the result line, and
  nothing is written to standard error

#### Scenario: A log line after the result
- **WHEN** something logs through the worker's logger after the result line was written
- **THEN** nothing more is written, and the result line stays the last line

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
