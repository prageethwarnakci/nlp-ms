## Context

See `proposal.md`. The Job builder (`buildWorkerEnv`, `src/core/knowledge-ingestion-job.ts`) puts the uri, the content and the metadata JSON in env `value`s; the worker (`src/jobs/knowledge-ingest-worker.ts`) reads them from `process.env`. The limits of the change `ingest-job-content-byte-limit` are applied to the same three values.

## Measured

On a kind cluster with Kubernetes v1.36.1 (pods with one env `value`):

- 131,000 `$` written as 262,000 bytes: the pod starts and the process gets 131,000 bytes.
- 131,100 plain bytes: the process does not start (`exec /usr/local/bin/node: argument list too long`).
- Unescaped `$€|$é|$$|$(HOSTNAME)|$`: the process gets `$€|$é|$|$(HOSTNAME)|$`. In the source of 1.28, 1.30, 1.33, 1.34 and 1.35, `expand.go` writes back one byte of the character after a lone `$` (`string(input[0])`); 1.36.0 takes the whole character.

## Decisions

### D1: Escape in the builder, not in the worker

Each `$` is written as `$$` (`escapeEnvValue`), which the kubelet's expansion turns back into one `$`, so the worker is unchanged. A worker-side fix cannot work: after the expansion the original text is gone. Passing the text another way (base64 in the value, a ConfigMap or Secret, stdin) changes the Job's shape and the worker, which #659's admission policy would have to follow; rejected. The request id and the other variables are the server's or the operator's text and are left as they are.

### D2: The byte limits count the value as written

GitHub #712 asks that the limits of #617 count the escaped length, so each value's size is `envValueBytes` (its UTF-8 bytes and one per `$`), in the shared content check and in the runner's guard alike. The annotation bound counts it already, since it is computed from the manifest.

For the three single-value limits this is stricter than the kernel needs: the 131,072-byte cap is on the string the process gets, after the expansion, which is the text as sent. A document within as many bytes of the limit as it holds `$` characters is refused although its pod would start. It fails closed, with a message that says why. Counting the text as sent for those three limits (and keeping the annotation bound as it is) would lift it; that is a one-function change if it is wanted.

### D3: A U+0000 is refused, not replaced

Refusal in the shared request check (Job mode, `checkKnowledgeIngestRequest`), content and uri alike, so REST and MCP answer alike and before the frontmatter check, the duplicate search and any log line that would carry the uri (review CR-001, CR-002); and again in the runner's guard (`assertJobRequestWithinLimits`) for any other caller. REST's default uri pattern refuses a NUL already, MCP has no pattern. A refusal's log line never holds a uri that has a U+0000. Stripping or replacing the character would store a document that differs from the one sent, which is the defect of #712 again. The metadata needs no rule, since `JSON.stringify` writes a NUL as six ordinary characters.

The runner's refusal for a NUL is a `KnowledgeIngestionRequestRefusedError`; the size refusal of #617 is now a subclass of it. The details gain `contentNulIndex` and `uriNulIndex`, which name the input, give the caller the position, and let `classifyIngestFailure` rebuild the message from numbers only (audit AU-002 of #617).

### D4: Direct mode is not changed

#629 leaves direct mode as a separate question to measure first (whether the embedding provider and the vector store take a NUL). Not measured here.

### Human design gate (AGENTS.md)

None applies. Both issues state their expected outcome and leave no choice to a human; the REST and MCP contracts gain two optional detail fields and no new code or status (a NUL request answered 500 before and 400 now); no security model, ownership boundary, dependency or migration changes.

## Risks / Trade-offs

- [A document just under the old limit that holds `$` is now refused] → D2; the message and the docs say that each `$` counts as two.
- [Documents ingested through a Job before this change may be stored changed] → Not repaired here; the changelog fragment tells operators to ingest them again.
- [A lone UTF-16 surrogate in the content is replaced on the way through the apply] → Not measured and not part of these issues; recorded under Known limitations in the PR.

## Migration Plan

None. Reverting the PR restores the old behaviour.

## Open Questions

None.
