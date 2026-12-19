## Purpose

Defines what a Job-mode knowledge ingest does with the caller's text, which travels to the ingest worker in environment values of the Job's container. Created by change `carry-ingest-text-unchanged-in-job-env` (GitHub #712, #629).

## ADDED Requirements

### Requirement: The ingest worker reads the caller's uri, content and metadata exactly as sent
Kubernetes expands `$$` and `$(NAME)` in an env `value`. The Job builder SHALL write each `$` of the uri, the content and the metadata JSON text as `$$`, so that the expansion gives the worker exactly the text the caller sent. No other variable of the Job SHALL change, and the Job SHALL have the same fields and variables as before.

#### Scenario: Text that Kubernetes would expand
- **WHEN** a Job-mode ingest carries `echo $$`, `$(EMBEDDINGS_PROVIDER)`, `$(KUBERNETES_SERVICE_HOST)`, a lone `$` and a `$` before a non-ASCII character in its uri, content or metadata
- **THEN** the stored document holds that text unchanged

### Requirement: The byte limits count the value as the Job writes it
Every byte limit of a Job-mode ingest (the content's, the metadata's and the uri's own limit, and the bound of the Job's annotation) SHALL count the value as the Job writes it, each `$` as two bytes. The `contentBytes`, `metadataBytes` and `uriBytes` details SHALL be that count, `contentLength` SHALL stay the content's length as sent, and the message of a refusal for one value SHALL say that each `$` counts as two.

#### Scenario: Content with many dollars
- **WHEN** a Job-mode ingest carries 65,522 `$` characters (131,044 bytes as written)
- **THEN** it is refused with `INVALID_CONTENT`, `contentBytes: 131044` and `maxBytes: 131043`, and no Job is created

### Requirement: A U+0000 in the content or the uri is refused before any Job is submitted
A container's environment cannot hold U+0000. A Job-mode ingest whose content or uri contains one SHALL be refused with `INVALID_CONTENT` (HTTP 400 on REST, the tool's existing error result on MCP) before any Job is submitted. The message SHALL name the input and the cause and SHALL hold no part of the request; the details SHALL hold `contentLength` and the position of the first U+0000 (`contentNulIndex` or `uriNulIndex`, in characters from 0). The refusal SHALL also come before the frontmatter check and the duplicate search, after the content's character rules; for the content, before the byte limit. No log line of the refusal SHALL hold the uri when the uri holds a U+0000. The metadata is not refused: its JSON text writes a U+0000 as an escape. Direct mode is not changed.

#### Scenario: Content with a U+0000
- **WHEN** a Job-mode ingest carries content with a U+0000, over REST or MCP
- **THEN** both answer `INVALID_CONTENT` with the same message and numbers, and no Job is created

#### Scenario: A uri with a U+0000
- **WHEN** an MCP `manageKnowledge` ingest in Job mode carries a uri with a U+0000
- **THEN** it is refused with `INVALID_CONTENT` naming the uri, and no Job is created

#### Scenario: A uri with a U+0000 and invalid frontmatter
- **WHEN** the same ingest's content also has frontmatter that would be refused
- **THEN** the answer is the U+0000 refusal, and neither the answer nor a log line holds the uri

#### Scenario: Direct mode
- **WHEN** knowledge ingestion runs in direct mode and the content holds a U+0000
- **THEN** this rule does not refuse it
