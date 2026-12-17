# knowledge-ingestion-job-content-limit Specification

## Purpose
Defines the largest document a Job-mode knowledge ingest accepts, counted in UTF-8 bytes, and what the caller gets for a request over it: a controlled refusal that names the limit in bytes, before any Job is submitted, instead of a Job that cannot start or a submission the cluster refuses. The bytes are those of the value as the Job writes it, each `$` twice, which the `knowledge-ingestion-job-caller-text` capability defines together with the refusal of U+0000; the scenarios here use text with no `$`. Created by change `ingest-job-content-byte-limit` (GitHub #617).

## Requirements

### Requirement: A Job-mode ingest accepts at most 131,043 UTF-8 bytes of content
When knowledge ingestion runs in Job mode (`KNOWLEDGE_INGESTION_MODE=job`, the only mode the chart sets), an ingest whose content, as the Job writes it (in UTF-8, each `$` twice), is longer than 131,043 bytes SHALL be refused after the request's own validation (on REST the uri format and the empty-content check, on MCP the presence of the parameters) and after the character rules, and before the duplicate search: no duplicate search, no embedding, no storage and no Job. The limit is the most bytes one environment string can hold when the Job's pod is started (131,072, the kernel's cap on one argument or environment string), less the name of the variable that carries the content, the `=` and the terminating NUL; it SHALL be derived from that name, so renaming the variable keeps it right. The limit SHALL count bytes, not characters: a character takes one to four bytes. Content of exactly 131,043 bytes as written SHALL be accepted by this rule.

The refusal SHALL be the ingest's existing content error: code `INVALID_CONTENT`, answered by `POST`/`PUT /api/v1/knowledge` as HTTP 400 and by the MCP `manageKnowledge` `ingest` operation as its existing error result (`success: false`, `error.code`, `error.message`, `error.operation: 'ingest'`). Its message SHALL state the limit in bytes and that it counts bytes; it SHALL NOT contain any part of the content. Its details SHALL hold `contentLength` (the characters, as every `INVALID_CONTENT` error holds), `contentBytes` (the content's UTF-8 length as the Job writes it) and `maxBytes` (131,043).

The limit SHALL apply to Job mode only. Direct mode SHALL keep accepting content up to the character limit (`KNOWLEDGE_CONTENT_MAX_LENGTH`, 10,485,760 by default) as it does today, and the knowledge-base git sync, which ingests in process and does not use the shared content check, SHALL be unchanged. The character rules (minimum after trimming, maximum as received) SHALL run first and SHALL keep their messages, so content over the character maximum gets the character message.

#### Scenario: Content at the limit
- **WHEN** a Job-mode ingest carries ordinary ASCII text (no `<`, `>`, `&` or `$`) of exactly 131,043 bytes, with its uri and metadata within their limits
- **THEN** the byte rule does not refuse it, and the ingest proceeds: a Job is submitted whose pod starts and ingests the document

#### Scenario: One byte over the limit
- **WHEN** a Job-mode ingest carries ASCII content of 131,044 bytes
- **THEN** it is refused with `INVALID_CONTENT` (HTTP 400 on REST), the message names 131,043 bytes, the details hold `contentBytes: 131044` and `maxBytes: 131043`, and no Job is created

#### Scenario: A multi-byte document is counted in bytes
- **WHEN** a Job-mode ingest carries 43,681 characters U+20AC (3 bytes each, 131,043 bytes in all)
- **THEN** the byte rule does not refuse it
- **AND WHEN** it carries 43,682 of them (131,046 bytes, far under the character limit)
- **THEN** it is refused with `INVALID_CONTENT` and `contentBytes: 131046`

#### Scenario: Four-byte characters
- **WHEN** a Job-mode ingest carries 32,760 characters U+1F600 (4 bytes each, two UTF-16 units each, 131,040 bytes in all)
- **THEN** the byte rule does not refuse it
- **AND WHEN** it carries 32,761 of them (131,044 bytes)
- **THEN** it is refused with `INVALID_CONTENT`

#### Scenario: The refusal is at once and submits nothing
- **WHEN** a Job-mode ingest of 200,000 bytes is refused
- **THEN** the answer arrives without waiting for any Job, no call is made to the plugin that applies the Job, and no Job exists for the request

#### Scenario: The refusal does not echo the content
- **WHEN** content over the limit is refused
- **THEN** neither the message, the details nor the log line written for the refusal contains any part of the content

#### Scenario: Both transports give the same answer
- **WHEN** the same content of 131,044 bytes is sent to `PUT /api/v1/knowledge` and to the MCP `manageKnowledge` `ingest` operation in Job mode
- **THEN** REST answers 400 `INVALID_CONTENT` and MCP returns `error.code: 'INVALID_CONTENT'`, with the same message and the same details

#### Scenario: Direct mode is unchanged
- **WHEN** knowledge ingestion runs in direct mode and the content is 200,000 bytes
- **THEN** the byte rule does not apply and the ingest proceeds as today

#### Scenario: Content over the character limit
- **WHEN** a Job-mode ingest carries more characters than `KNOWLEDGE_CONTENT_MAX_LENGTH`
- **THEN** the answer is the character message (`Content must not exceed <max> characters`) with its `maxLength` detail, as today

### Requirement: A Job that cannot be submitted or started because of the request's size is refused before it is submitted
Whatever the content's size in bytes, a Job-mode ingest SHALL either be submitted as a Job the cluster accepts and whose pod can start, or be refused before any Job is submitted with a controlled error that names the limit in bytes. Two further limits SHALL be checked on the Job the server is about to submit, in addition to the content's own byte limit:

- **One environment value:** each of the request's uri, content and metadata (the metadata as the JSON text the Job carries) travels as one environment value of the Job's container, and no such value, counted as written, may exceed 131,072 bytes less its variable's name, the `=` and the NUL: 131,043 for the content, 131,042 for the metadata and 131,047 for the uri.
- **The cluster's annotation limit:** the Job is submitted by client-side apply, which stores a copy of the whole object, JSON-escaped, in the Job's `kubectl.kubernetes.io/last-applied-configuration` annotation, and the cluster refuses an object whose annotations together exceed 262,144 bytes. The Job SHALL NOT be submitted when an upper bound of that annotation's size exceeds 262,144 bytes. The bound SHALL never be below the annotation the cluster would build: it counts the Job as compact JSON, the six-byte escapes the apply writes for `<`, `>` and `&`, and a safety margin of at least 1 KiB. A document whose size is within the margin of the limit MAY be refused although the cluster would have accepted it. The bound SHALL assume the `kubectl` that runs the apply (the one in the agentic-tools plugin image, `plugins.agentic-tools.image` in the chart) is built with Go 1.22 or later (kubectl v1.30 or later), which writes U+0008 and U+000C as the two-byte `\b` and `\f`; the operator documentation and the chart SHALL state that requirement and what happens with an older `kubectl` (a Job the bound accepts may be refused by the cluster, which is the uncontrolled failure of before this change).

A refusal under either rule SHALL have code `INVALID_CONTENT` and answer HTTP 400 on REST and the tool's existing error result on MCP. Its message SHALL name the limit in bytes (131,072-derived value for an environment value, 262,144 for the annotation) and the input that is too large, and SHALL NOT contain any part of the request. Its details SHALL be numbers only: `contentLength` always, and then the size of the input that is too large with the limit it exceeded: `contentBytes` and `maxBytes` for the content, `metadataBytes` and `maxBytes` for the metadata, `uriBytes` and `maxBytes` for the uri; for the annotation rule `contentBytes`, the bound (`annotationBytes`) and the limit (`maxAnnotationBytes`). A refusal for the metadata or the uri SHALL NOT carry a `maxBytes` next to a `contentBytes`, because the two would then describe different inputs.

#### Scenario: Content within the byte limit that escapes beyond the annotation limit
- **WHEN** a Job-mode ingest carries 131,000 bytes made only of `<`, `>` and `&` characters (the apply writes each as a six-byte escape: about 786,000 bytes)
- **THEN** it is refused before any Job is submitted with `INVALID_CONTENT`, the message names 262,144 bytes, and no Job is created

#### Scenario: Ordinary markdown at the byte limit
- **WHEN** a Job-mode ingest carries ordinary markdown of exactly 131,043 bytes
- **THEN** neither rule refuses it, and the Job is submitted, started and completes

#### Scenario: Metadata over its environment-value limit
- **WHEN** a Job-mode ingest carries valid content and metadata whose JSON text is 131,043 bytes
- **THEN** it is refused before any Job is submitted with `INVALID_CONTENT`, the message names 131,042 bytes and says the metadata is the input that is too large
- **AND WHEN** the metadata's JSON text is 131,042 bytes
- **THEN** this rule does not refuse it

#### Scenario: A uri over its environment-value limit
- **WHEN** a Job-mode ingest carries a uri of 131,048 bytes
- **THEN** it is refused before any Job is submitted with `INVALID_CONTENT`, the message names 131,047 bytes and says the uri is the input that is too large

#### Scenario: The bound is never below the real annotation
- **WHEN** the annotation that the cluster would build for any accepted Job is measured
- **THEN** it is at most the bound the server computed, and at most 262,144 bytes

#### Scenario: A refusal under these rules is a 400 on REST
- **WHEN** a Job-mode ingest is refused because its metadata or its escaped form is too large
- **THEN** `PUT /api/v1/knowledge` answers 400 with code `INVALID_CONTENT`, not 500 `INGEST_ERROR`, and the response holds the numbers and the message the rule defines and nothing from the request

### Requirement: Every refusal under these rules is logged without the request
Every refusal under this capability SHALL be logged once at warning level with a structured entry that holds the `requestId`, the `uri` cut to its first 2,048 characters (a refusal because the uri is too large holds no uri, only its size), and the numbers that decided it, the same numbers as the refusal's details (`contentLength` and the input's size and limit: `contentBytes` and `maxBytes`, `metadataBytes` and `maxBytes`, `uriBytes` and `maxBytes`, or `contentBytes`, `annotationBytes` and `maxAnnotationBytes`). The entry SHALL NOT hold the content, the metadata, or any part of them.

#### Scenario: A refusal is logged with numbers only
- **WHEN** a Job-mode ingest of 131,044 bytes is refused
- **THEN** one warning is logged with the request id, the uri, `contentBytes: 131044` and `maxBytes: 131043`, and nothing of the content

### Requirement: A document over the limit is a documented limitation of Job mode, not an undocumented failure
The REST API document, the quick reference, the knowledge-base tool page and the ingestion architecture page SHALL state that Job mode accepts at most 131,043 bytes of content (counted in UTF-8 bytes, not characters), that a request over it is refused with 400 `INVALID_CONTENT` before any Job is submitted, and that direct mode and the knowledge-base git sync are not limited by it. No page SHALL describe Job mode as the mode for large documents.

#### Scenario: A reader looks for the size limit
- **WHEN** a reader opens the REST API document's ingest section
- **THEN** it states the 131,043-byte Job-mode limit next to the character limit, with the error a caller gets
