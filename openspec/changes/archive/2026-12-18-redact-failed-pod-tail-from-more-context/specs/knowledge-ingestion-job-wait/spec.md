## MODIFIED Requirements

### Requirement: The failed-pod diagnostics carry the worker's result, never its log lines
When the runner fails an ingest because the Job reported the `Failed` condition, the timeout elapsed, or a status query returned a kubectl error, the message of the error it throws SHALL carry diagnostics made of the Job's pods with their phases (`pods: <name>=<phase>[/<reason>] ...`) and, when one of them failed with a result, that result. (For the kubectl error, `manageKnowledge` answers its caller a fixed text naming the requestId, as the requirement "A status query that fails ends the wait" says; the diagnostics are then in the server log only.) The runner SHALL pick the first pod of the Job's listing whose phase is `Failed` and read the last 50 lines of its log, plus up to 200 lines of context in front of them (the log is read with `--tail=250`, and a line before the last 50 is never logged). Beside that read, not after it, the runner SHALL read the log with `--tail=51`, and SHALL use that text when the read of 250 lines fails (the plugin buffers 100 MiB of kubectl output at most), so that the longer read never costs the warning or the result. It SHALL treat the last non-empty line as the worker's result only when that line is a JSON object whose `success` is `false` and whose `error.message` is a non-empty string. The diagnostics then read `pods: <summary>; <pod> result: <message>`, where `<message>` is the worker's text on one line, with credential-shaped values redacted, and cut to at most 500 characters, truncation marker included. In every other case the diagnostics read `pods: <summary>` and nothing more: the last line is not JSON (a stack trace of a worker that crashed before it printed a result, or a log line), it is JSON that is not a failure result, the result has no usable message, the log is empty, or the log could not be read. The message SHALL NOT carry any other line or text of the pod's log.

The runner SHALL write the log it read to the server log, and only there: one warning that carries the request id, the Job name, the namespace and the pod name, and the 50 lines on one line, with credential-shaped values redacted. A tail longer than 4000 characters SHALL be cut to its last 4000 characters, truncation marker included, so that the end of the log, where the worker's result or the first line of its stack trace is, is the part kept. Before the redaction, a tail longer than 1 MiB (1,048,576 characters, the most the redaction reads without cutting the text itself) SHALL be reduced to its last whole lines that fit in 1 MiB (the lines and the line breaks between them total at most 1,048,576 characters), so that a very large log does not lose its end to the redaction's own cut at 1 MiB and no credential written on one line is cut in half; a final line longer than 1 MiB contributes no text, and the logged tail is then the truncation marker alone. A credential whose key and value are on different lines is redacted whole whenever both lines are in the text the redaction is given. The text starts at a line boundary, and that boundary can fall between a key and its value: at the start of the 50-line window (for a log of any size) or at the cut at 1 MiB. So the runner SHALL read more than the last 50 lines of the log: the lines before the last 50 are context that is never logged, and so is every line read before a cut at 1 MiB. The context SHALL be judged twice, as the one line before the logged text and as all the lines read before it, each with the lines dropped after it. While either judgement leaves a credential open at its end (a credential key and its separator, a credential key whose separator starts the next line, an authorization scheme, or an unterminated quote of a credential's value), the runner SHALL drop the next line of the logged text, so that a value whose key is outside the logged text is not logged as written, and reading more lines never shows a line that the one line before the text would have dropped; a context that leaves nothing open drops nothing, and the first logged line stays. The runner SHALL NOT drop the last line of the log (the worker's result, or the end of a stack): at most one line less than the logged text has is dropped, so the logged tail is never the truncation marker alone for that reason. The context lines are for the logged warning only: the result the caller's message is read from, and the check that the log is empty, SHALL use the last 50 lines. That is best effort, and it reaches the server log only, never a caller: the context is 200 lines, so a credential whose key is further back than that is not seen; a value that is the only line left (the last line is never dropped, so the last line alone after a full drop, or the single line that fits the 1 MiB cut, is logged as written), a quoted value that opened more than 1 MiB before the end of the context (only its last 1 MiB is judged), and a secret in a shape the redaction does not know, are not caught, and a context that merely ends in a credential word costs the next line; and a quoted value ends where another credential begins (the redaction no longer pairs an unterminated quote with the opening quote of the credential after it), so a credential written on one line after an unterminated quote INSIDE the logged lines is redacted. The redaction SHALL see the whole of a tail of at most 1 MiB, so that a credential whose key and value are on different lines (a quoted value with a real line break, or `key:` at the end of one line and the value on the next) and both in the tail, is redacted whole, and the redaction SHALL NOT cut the text it is given at an output bound of its own, even when it makes the text longer (a short `?a` becomes `?***`). A logged tail that lost lines to the 1 MiB reduction, or whose first lines were dropped because they follow an open credential, begins with the truncation marker even when what is left is at most 4000 characters, so that a reader can tell lines were dropped; a tail that lost nothing, and one that only lost context lines, carries no marker. Building the diagnostics SHALL NOT throw and SHALL NOT change the error being reported: a log that cannot be read, a line that cannot be parsed, or a server log write that fails leaves the error with the same prefix, pod summary and closing text, and at most without the worker's result.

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
- **WHEN** both log reads fail (the plugin call fails, is rejected, or returns a nested failure), or the read that is used returns no text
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

#### Scenario: The longer read fails
- **WHEN** the read with `--tail=250` fails and the read with `--tail=51` succeeds
- **THEN** the message and the warning are built from the 51 lines, with their first line as context

#### Scenario: A key further back than one line is not logged as written
- **WHEN** the first logged line is the value of a credential whose key is up to 200 lines before it: `db password:` and a blank line, or a quoted value over three or more lines, or `Authorization: Bearer` and a blank line
- **THEN** the logged tail does not hold that line, begins with a truncation marker and ends with the result line

#### Scenario: The one line before the text is still judged alone
- **WHEN** the two lines before the first logged line are `Authorization: Bearer` and `password:`, which read together as closed, and the first logged line is `<value>`
- **THEN** the logged tail does not hold `<value>`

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
- **WHEN** the timeout elapses while the Job's first pod is `Failed`, its container having ended with `Error`, and its second is `Running`, and the failed pod's log ends with a failure result
- **THEN** the message is `Knowledge ingestion job did not complete (pods: <first>=Failed/Error <second>=Running; <first> result: <message>): timed out after <n>s`, built by the same rules, and the Job is deleted afterwards as before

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
most one poll interval plus that 30 second limit; the pod-diagnostic steps that precede a timeout
error (`kubectl get pods`, then two `kubectl_logs` reads made at once, each a plugin call with the same
30 second limit) can add up to two more such limits, and the deletion of the Job that follows them (the requirement "A Job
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
starts the two pod-diagnostic steps (the pod lookup, then the two log reads made at once), each of which can take up to the same 30 second limit, so the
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
