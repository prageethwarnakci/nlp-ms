## Context

`loggedFailedPodTail` drops the lines at the front of the logged tail while the text before them leaves a credential open (`leavesCredentialOpen`). Before this change that text was one line.

## Goals / Non-Goals

**Goals:** close the limits of GitHub issue #526 that more context lines close: a key further back than one line, and a blank line between a key and its value.

**Non-Goals:** the other limits of #526, each of which needs a decision of its own:

- A quoted value opened more than 1 MiB back: the redaction reads 1 MiB (`MAX_TEXT_BEFORE_REDACTION`, set below a backtracking overflow). Seeing further needs a change to the shared helper or state carried across pieces of the text.
- A value that is the only line left: the last line is never dropped, because it is the cause of the failure. Dropping or masking it trades the cause for the value.
- A context that ends in a credential word costs the next line: this is over-dropping, not a leak; a narrower test would risk logging a value.
- A secret with no key, a cookie, a PEM key, an unusual encoding: new redaction patterns, in the shared helper.
- The key of a credential that stays readable inside a quoted value: accepted in review CR-006 of PR #518 and pinned by a test.

## Decisions

**D1: read 250 lines, not the whole log.** The plugin buffers at most 100 MiB of kubectl output. A read of the whole log could exceed it, and then both the warning and the worker's result for the caller are lost. 200 lines of context is a bounded margin (D2 covers its own failure), much longer than the multi-line values expected in a worker log (no real worker log was measured).

**D2: a read of 51 lines beside the longer one.** Even 250 lines can pass 100 MiB where 51 do not, so the 51-line read is made too and used when the longer one fails. The two run at once: a retry after the failure would add a third 30 second call to the diagnostics and to the error's delay, which the docs and the spec state. Cost: one more log read for each failed Job.

**D3: judge the one line and the whole context.** A longer text is not always read as more open: `Authorization: Bearer` followed by `password:` reads as a bearer token, which leaves nothing open, while `password:` alone does. Replacing the one line with the whole context would then log a value that is hidden today. With both judgements the set of dropped lines only grows.

## Risks / Trade-offs

- [Judging a long context costs time] → measured on a developer machine: 1.5 ms per judgement for 200 lines of 250 characters, 23 to 32 ms at the 1 MiB window. At most 49 lines are dropped with four judgements each, so the worst case is about 3 s, only for an abnormal log, on a path that has already failed.
- [More lines are over-dropped, for example after a quote that is never closed far back] → the redaction would mask that text too; the pod's own log has the dropped lines while the Job exists.

## Migration Plan

No migration. Rolling back restores the one-line context.
