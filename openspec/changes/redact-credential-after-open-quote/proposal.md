## Why

The failed-pod log tail warning (`Knowledge ingestion job failed pod log tail`, GitHub issue #400) was made safe for a credential split across a line boundary by PR #477 (issue #452): the runner reads one line of context and drops the lines that follow an open credential. What PR #477 left, in the issue's own words, is a gap of the redaction itself: `safeErrorText` pairs a quote with the NEXT quote, so with a quote left open by one line (`token="zzz`) the opening quote of the next credential (`password="S"`) was taken for its closing quote, and the later value was logged as written (`token="***"S"`). `safeErrorText('token="zzz\npassword="S"')` leaked `S` with no cut at all, and with the three lines `api_key="aaa`, `token="zzz`, `password="..."` the start of the second value (`zzz`) was logged. The text goes to the server log only (the exposure is no wider than before #400), but a credential value in a log is the defect.

## What Changes

- `safeErrorText`'s quoted-value rule ends a quoted value in front of whitespace followed by another credential's key and its `=` or `:`, as it ends it at its own closing quote. A later credential after an unterminated quote is redacted whole. Because the cut alone would show the tail of a quoted value that holds a credential-shaped `key=` (`password="my token=ABC done" end`), the redaction takes the union of the new spans and those of the pairing of before.
- The lines the tail drops after an open quote now follow from the same fact: a quote left open by line B no longer reads as closed by line C's quote, so the runner (unchanged logic) sees that the text after A and B still leaves a quote open and drops C too.
- The unit tests that pinned the gap as a known limit are turned into regression tests; the spec, the troubleshooting guide and the code comment no longer list the gap.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `bounded-ai-text`: one added requirement, "A quoted credential value ends where another credential begins" (the redaction the rule applies).
- `knowledge-ingestion-job-wait`: the requirement "The failed-pod diagnostics carry the worker's result, never its log lines" no longer lists the quote pairing as a remaining gap, and gains two scenarios.

## Impact

- Code: `src/core/safe-error-text.ts` (`NEXT_CREDENTIAL`, the quoted alternatives of `KEY_VALUE_PAIR`, and `redactKeyValuePairs`, the union with `KEY_VALUE_PAIR_PAIRED`); the comment of `loggedFailedPodTail` in `src/core/knowledge-ingestion-job.ts`. The runner's logic is unchanged.
- Callers of `safeErrorText` / `boundAiText` (resolveIntent AI text, dispatch audit columns, `version` diagnostics, plugin client, unexpected-error log, vector health check): on a text with an unterminated quote followed by a credential, the later credential is now redacted too; no value text the redaction hid before is shown now (the output is the union of the old and the new spans); the one exception is the key position of a credential written inside an old quoted value, where text stuck to a credential word can be shown (`password="abc hunter2_token: xyz"` gives `password="***" hunter2_token: ***"`, see design D1). No output shape, bound or marker changes.
- Tests: `tests/unit/core/safe-error-text.test.ts`, `tests/unit/core/safe-error-text-never-reveals-more.test.ts` (the property against a copy of the redaction before), `tests/unit/core/knowledge-ingestion-job.test.ts`.
- Docs: `docs/troubleshooting.md`; changelog fragment `452-redact-credential-after-open-quote.bugfix.md`.
- MCP tool schemas, REST paths, configuration and dependencies: unchanged. No migration; reverting restores the pairing gap.
- What it leaves (best effort, unchanged): the context is one line (a credential on three or more lines whose key is before it, a blank context line between key and value, a quoted value that opened more than 1 MiB back), a context line that merely ends in a credential word costs the next line, a value that is the only line left, and a secret in a shape the redaction does not know.
