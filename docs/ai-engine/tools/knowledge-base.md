---
sidebar_position: 7
---

# Knowledge Base Guide

**Complete guide for ingesting and searching organizational documentation with nlp-ms.**

## Overview

Knowledge Base provides semantic search over organizational documentation. Documents are ingested, chunked, and stored in a vector database. Users can then search this knowledge base using natural language queries through the `manageKnowledge` tool.

### What is Knowledge Base?

Knowledge Base allows you to:
- **Ingest documents** into a searchable vector store
- **Search semantically** using natural language to find relevant content by meaning, not just keywords
- **Maintain provenance** with full source URLs so users can verify and explore original documents

### How It Works

1. **Ingestion**: Documents are split into chunks (~1000 characters), embedded, and stored in Qdrant
2. **Search**: Queries are embedded and matched against stored chunks by semantic similarity
3. **Results**: Matching chunks are returned with source URI, relevance score, and metadata

### Key Concepts

| Concept | Description |
|---------|-------------|
| **URI** | Full URL identifying the source document (e.g., `https://github.com/org/repo/blob/main/docs/guide.md`) |
| **Chunk** | A segment of a document stored with its embedding for semantic search |
| **Semantic Search** | Finding content by meaning similarity, not just keyword matching |

## Prerequisites

Before using Knowledge Base, ensure you have completed one of the following setups:

- **[Deployment Guide](../setup/deployment.md)** (recommended for this fork) - Installs the AI Engine with integrated Qdrant; nothing else is needed for Knowledge Base
- **[Stack Installation](https://devopstoolkit.ai/docs/stack)** - The upstream toolkit's full stack guide, bundling components (e.g. a controller) this fork doesn't use for Knowledge Base

Both setups include the required Vector DB (Qdrant). You also need an embedding provider API key - see [Embedding Provider Configuration](../setup/deployment.md#embedding-provider-configuration).

## Who May Change the Knowledge Base

The knowledge base holds the specification catalogue (`spec-identity-catalogue.md`) that dispatch trusts, so writing to it can be kept to the callers you choose (GitHub issue #431).

- **With [named callers](../setup/authentication.md#named-callers)**, `ingest`, `deleteByUri`, `deleteAll` and `rollback` need the role `knowledge-writer`, over MCP and over the REST API. Without it the call is refused and nothing is changed: `This request needs the role knowledge-writer, which the caller does not have.` Searching, listing versions and asking questions need no role. The shared token has no role unless you give it one (`callerAuth.sharedToken.roles`).
- **With one shared token** (no callers file), there is no restriction: every holder of the token can change the knowledge base.

Git Sync is not affected: its job writes through the plugin, not through the server. Whoever can push to the synced repository can therefore change the knowledge base without the role.

## Knowledge Base Operations

The `manageKnowledge` tool supports four operations: `ingest`, `search`, `deleteByUri`, and `deleteAll`.

### Ingesting Documents

There are two ways to ingest documents into the knowledge base:

#### Option 1: Git Sync (Recommended for Git Repositories)

For documentation stored in Git repositories, configure `knowledgeSync` in your Helm values — an in-repo CronJob worker (`src/jobs/knowledge-git-sync-worker.ts`) automatically:
- Syncs every `.md` file under a configured path from your repo
- Keeps the knowledge base up to date on a schedule (standard crontab syntax)
- Handles updates via a stable per-file URI, so re-syncing upserts rather than duplicates

This is "set and forget" - once configured, your Git documentation stays in sync. See `knowledgeSync` in the [Helm values file](https://github.com/prageethwarnak/nlp-ms/blob/main/charts/values.yaml) for the full source schema (`repository.url`/`branch`/`secretRef`, `basePath`, `schedule`).

#### Option 2: Via AI Agent (For Ad-Hoc Ingestion)

For documents outside Git, or when you need to quickly add something, use your AI coding agent (Claude Code, Cursor, etc.). Simply ask it to ingest content in natural language.

**What you can ingest:**
- **Local files**: Point to files in your project or filesystem
- **Pasted text**: Copy-paste content directly into the chat
- **Multiple documents**: Ask the agent to ingest several files at once
- **Any text format**: Not limited to markdown - any text content works

**Example**:
```text
Ingest examples/knowledgebase/im/baseline/intent/nlp-ms/architecture/03-pipeline-stages.md
```

**Response**:
```text
Successfully ingested examples/knowledgebase/im/baseline/intent/nlp-ms/architecture/03-pipeline-stages.md into the knowledge base.
The document was split into 37 chunks and stored with URI
https://github.com/prageethwarnak/nlp-ms/blob/main/examples/knowledgebase/im/baseline/intent/nlp-ms/architecture/03-pipeline-stages.md.
```

**What happened behind the scenes:**
- AI coding agent read the file content
- Constructed the full URI from the file path
- Called `manageKnowledge` with `operation: "ingest"`
- Document was chunked (~1000 characters per chunk) and stored with embeddings

### Searching the Knowledge Base

Search for relevant information using natural language queries. The system finds semantically similar content and synthesizes an answer.

**Example**:
```text
Search knowledgebase to explain how the intent resolution pipeline works.
```

**Response**:
```text
How the Intent Resolution Pipeline Works

The resolution pipeline turns free-text intent into a gated, confirmed write
against IC-MS through six sequential stages:

1. Normalize - Extract entities (location, service type, constraints) from
   the free-text intent.
2. Spec Match - Multi-domain resolution: match the extracted service type
   against the registered domain catalogue.
3. Defaults - Populate unstated fields using domain-specific defaults from
   the knowledge base.
4. Construct - Build the POST body for the target service (IC-MS or ID-MS).
5. Operation Classification - Classify the request against the catalogued
   operations to determine safety class and scope.
6. Dispatch Gate - Gate the write behind a confirmation token before
   anything is actually submitted.

A KB search phase runs upfront, before any stage, to pull in the relevant
domain's resolution config and spec identity catalogue.

Sources:
- https://github.com/prageethwarnak/nlp-ms/blob/main/examples/knowledgebase/im/baseline/intent/nlp-ms/architecture/03-pipeline-stages.md
```

**What happened behind the scenes:**
- Query was embedded and matched against stored chunks by semantic similarity
- Relevant chunks were retrieved from the knowledge base
- AI synthesized a coherent answer from the chunks
- Source URIs were included for verification

### Deleting Documents

Remove all chunks for a document by its URI. This is useful when a document is updated (delete then re-ingest) or removed from the source.

> **Note**: For Git repositories, the `knowledgeSync` CronJob worker handles document lifecycle automatically - it detects changes, deletes outdated chunks, and re-ingests updated content on its configured schedule.

**Example** (manual deletion):
```text
Delete the pipeline stages doc from the knowledge base
(URI: https://github.com/prageethwarnak/nlp-ms/blob/main/examples/knowledgebase/im/baseline/intent/nlp-ms/architecture/03-pipeline-stages.md)
```

**Response**:
```text
Done. Deleted 37 chunks for the pipeline stages doc from the knowledge base.
```

**What happened behind the scenes:**
- All chunks matching the URI were found in the knowledge base
- Each chunk was deleted from the vector database
- The document is no longer searchable

## Troubleshooting

### Check Knowledge Base Status

To verify the knowledge base is working and see how many documents are stored:

```text
Show nlp-ms status
```

Look for the `knowledgeBase` collection in the response:

```text
Collections

| Collection    | Status   | Documents |
|---------------|----------|-----------|
| knowledgeBase | ✅ Ready | 156       |
```

If the collection shows `⚠️ Not created`, no documents have been ingested yet. If it shows an error, check your Vector DB connection and embedding provider configuration.

## FAQ

**Q: How do I update a document?**
A: Simply re-ingest it. The system automatically deletes existing chunks for the URI before storing new ones.

**Q: How are documents chunked?**
A: Documents are split into chunks of approximately 1000 characters with 200 character overlap to preserve context across chunk boundaries.

**Q: Can I search across multiple repositories?**
A: Yes. All ingested documents are stored in the same knowledge base regardless of source. Search returns results from all sources, with URIs indicating the origin.

**Q: Can I filter search results to a specific document?**
A: Yes, using the `uriFilter` parameter with the document's exact URI. This is an exact match — it returns only chunks for that specific document, not all documents under a URI prefix.

**Q: Can I clear the entire knowledge base?**
A: Yes, using `operation: "deleteAll"`. This removes all chunks from the knowledge base permanently. Use it when you want a clean slate before re-ingesting updated content.

**Q: What ingestion modes are available?**
A: Two modes are available via `KNOWLEDGE_INGESTION_MODE`: `direct` (the server's own default when the variable is unset; the ingest runs in the server process) and `job` (the mode the Helm chart sets). In `job` mode the server creates one Kubernetes Job for each ingest, from its own image, so the chunking, embedding and storing run in that Job's pod; the server submits the Job and waits for its result. The `job` mode requires `KNOWLEDGE_INGESTION_JOB_IMAGE` and `KNOWLEDGE_INGESTION_PLUGIN_URL` to be set. It is not a mode for large documents: it has a size limit that `direct` mode does not (next question).

**Q: How large can a document be?**
A: At most 10,485,760 characters by default (`knowledge.validation.maxContentLength` in the Helm values), and at least 50 characters after trimming. In `job` mode, which the Helm chart sets, there is a further limit in bytes: **131,043 bytes of content**, counted in UTF-8 bytes, not characters (a character takes one to four bytes, so 43,681 euro signs are exactly 131,043 bytes), with each `$` counted as two because the Job writes it as `$$`. The Job carries the document in one environment value, and the Linux kernel takes at most 131,072 bytes for one environment string in all (name, `=`, value and the terminating NUL). A larger document that passed the request's own validation and the character bounds is refused with `INVALID_CONTENT` (HTTP 400 on the REST API, `success: false` with `error.code: "INVALID_CONTENT"` from the `manageKnowledge` tool) before any Job is submitted, and the message names the limit in bytes:

```text
Content must not exceed 131,043 bytes (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job
```

In `job` mode, content or a `uri` that holds the character U+0000 (NUL) is refused with `INVALID_CONTENT` too, because the environment value that carries it cannot hold one. Everything else is stored as sent, `$$` and `$(NAME)` included ([Job mode: the text the Job carries](../../knowledge-restful-api.md#job-mode-the-text-the-job-carries)).

The metadata's JSON text (131,042 bytes), the `uri` (131,047 bytes) and the size of the whole Job (the cluster's 262,144-byte limit on a Job's annotations, which text full of `<`, `>` and `&` reaches sooner because each takes six bytes there) are refused the same way. Direct mode and the `knowledgeSync` git sync are not limited by it.

⚠️ **Known limitation:** `job` mode cannot ingest a document over 131,043 bytes. The knowledge base's `vortex-intents.md` (168,658 bytes) is one: the git sync ingests it, but an ingest of it through the REST API or the tool is refused. The order of the checks, the numbers in the error and a full example are in the [REST API guide](../../knowledge-restful-api.md#job-mode-a-byte-limit).

## See Also

- **[Deployment Guide](../setup/deployment.md)** - Server deployment and configuration
- **[Controller Knowledge Source Guide](https://devopstoolkit.ai/docs/controller/knowledge-source-guide)** - Automated Git repository ingestion
- **[Tools and Features Overview](overview.md)** - Browse all available tools
