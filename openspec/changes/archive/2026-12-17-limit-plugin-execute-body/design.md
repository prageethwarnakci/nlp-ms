## Context

The plugin's one route with a body is `POST /execute` (`packages/agentic-tools/src/server.ts`). The server calls it through `JSON.stringify` (`src/core/plugin-client.ts`). The call that carries the most is `knowledge_chunk`, which holds a whole document (`src/core/knowledge-ingestion.ts`): at most `KNOWLEDGE_CONTENT_MAX_LENGTH` characters, 10,485,760 by default, in direct mode. In Job mode, the chart's, a REST or MCP ingest holds at most 131,043 bytes (#617, #723), but the KB sync ingests in-process and applies neither limit. A `vector_store` carries one chunk, its embedding and the uri and metadata of the ingest.

## Decisions

### D1: The limit is derived from the server's cap, not a flat 10 MiB

The issue suggests "such as 10 MiB, above the largest legitimate payload". 10 MiB is not above it: a document at the content limit is over 10 MiB of JSON for plain ASCII, about 30 MiB for three-byte characters and 60 MiB when every character needs a `\uXXXX` escape. The server accepts `6 × M + 1 MiB` (#318, `requestBodyLimitBytes`), so the plugin accepts that and 1 MiB more for what a call adds (the embedding, the payload fields): 65,011,712 bytes with the default `M`.

### D2: One variable on the plugin, set by the chart, never below the default

`AGENTIC_TOOLS_MAX_BODY_BYTES` is a number of bytes; the plugin does not learn about content limits. The chart computes it beside the ingress body size (`_input-limits.tpl`). A lowered `maxContentLength` does not lower it, because the KB sync does not apply that limit and would start failing. An entry of the same name in `plugins.agentic-tools.env` replaces the chart's, as `PORT` does. An invalid value gives the default with a warning, as the server's content limits do, so that a typo does not leave the plugin down. `M` is what the server reads: a whole number set as `KNOWLEDGE_CONTENT_MAX_LENGTH` in `extraEnv`, which is appended last, replaces `knowledge.validation`'s (review finding CR-001). The chart cannot read a `valueFrom` or a `$(VAR)`; it then keeps `knowledge.validation`'s and the documentation says to set the variable. That can be too small only if `extraEnv` also turns the chart's Job mode into `direct`: in Job mode a REST or MCP ingest is held to 131,043 bytes whatever `M` is (`checkKnowledgeContentLength`). Failing such a render instead was rejected: it would break installs that render today and need no larger limit.

Alternative: the plugin reads `KNOWLEDGE_CONTENT_MAX_LENGTH` and applies the formula. Rejected: an operator who wants another limit would have to reverse it, and a plugin run without nlp-ms has no content limit.

### D3: 413 as the server does it

Declared length first, then a count while reading; on the count, drop the chunks, pause the request and answer, and let `Connection: close` end the socket (`src/interfaces/mcp.ts`, `parseRequestBody`). The server's client received the 413, not a reset, for bodies of one byte over, twice and eight times a limit of 8 MiB on loopback (Node 26).

## Risks / Trade-offs

- [The limit bounds bytes, not memory] → A body under it can still take many times its size once parsed: 65 MB of `[],` killed the plugin for memory under a 512 MiB limit (run 2026-12-16 against the image built from this change). Many large requests at once add up too. Only a token holder can send them. Not fixed here: a lower limit would refuse legitimate ingests.
- [A document at the content limit with no break in it] → `knowledge_chunk` splits such text into single characters and ran out of heap at 10,485,760 CJK characters under 512 MiB, on `main` as well (6,000,000 passed; the same size with paragraphs passed). This is the chunker, not the body limit. Left as it is.
- [A limit set below what the server sends] → ingests of large documents fail, with `Plugin returned HTTP 413` in the server's log. The documentation says so.
- [A KB sync file whose call is over the limit] → The sync applies no content limit, so the limit is now its bound (review finding CR-002). Such a file fails alone at `knowledge_chunk`, before anything is written or retired (`tests/unit/jobs/knowledge-git-sync-plugin-refusal.test.ts`). With the default it takes a file of about 60 MB. On `main` under 512 MiB, `knowledge_chunk` handled 45,000,000 ASCII characters (46 MB) and 22,000,000 CJK characters (65.4 MB, just over the limit) and crashed at 64,000,000 ASCII and 30,000,000 CJK (run 2026-12-16), so only files between the limit and that point are newly refused; the variable raises it. A separate sync bound was rejected: the plugin's limit is one, and a second number could drift from it.

## Migration Plan

No migration. Reverting the change removes the limit.
