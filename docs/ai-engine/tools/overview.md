---
sidebar_position: 1
---

# Tools and Features Overview

**Quick reference to all 5 MCP tools registered by this server, grouped the same way they're categorized in the tool registry.**

This page is maintained by hand; nothing generates it or checks its tool list, descriptions or read-only flags against the tool registry (the `doc-code-paths` test only checks that the `src/` and `tests/` paths, links and heading anchors it cites exist). When a tool is added, removed or renamed, or its description or read-only behaviour changes (in `src/interfaces/mcp.ts` or the description constant it registers), update the page in the same change.

## Available Tools

### Intent

#### 🧭 `resolveIntent`
Convert natural language intent instructions into structured IC-MS/ID-MS request bodies. Resolves the spec identity and expression IRI from the knowledge base, extracts entities (location, targets, service type) from the natural language, populates defaults from the resolution config, and constructs the complete API request. Detects draft intent from NLP keywords and returns refinement guidance when the intent is ambiguous.
- **Read-only**: yes — never dispatches or mutates state; returns structured data plus a confirmation token for a subsequent `dispatchIntent` call.
- **Use when**: turning a plain-English request ("create a load balancer in Sydney") into a structured intent ready for dispatch.

#### 🚀 `dispatchIntent`
Execute a classified operation (from `resolveIntent`) against IC-MS/ID-MS. Requires a valid confirmation token from the resolve result. Routes by safety class (create → POST, conditional → GET-ETag-PATCH, read → GET, destructive → DELETE) and returns the dispatch outcome, or a dry-run preview.
- **Read-only**: no — this is the tool that actually executes writes. Supports `dryRun: true` for a safe preview before committing.
- **Use when**: you have a resolved intent and confirmation token and are ready to actually create/submit it.

### Knowledge

#### 📚 `manageKnowledge`
Manage the knowledge base: ingest documents, search with natural language, or delete chunks. Use `"ingest"` to store organizational documentation, `"search"` to find relevant content semantically, `"deleteByUri"` to remove all chunks for a document, `"deleteAll"` to clear the entire knowledge base, `"listVersions"` to see a document's version history, or `"rollback"` to restore a prior version as active.
- **Read-only**: no — supports deleteByUri, deleteAll and rollback in addition to ingest, search and listVersions.
- **Use when**: making organizational knowledge searchable, or managing what's in the knowledge base.
- **With [named callers](../setup/authentication.md#named-callers)**: `ingest`, `deleteByUri`, `deleteAll` and `rollback` need the role `knowledge-writer`; `search` and `listVersions` need no role.

#### 💬 `askQueries`
Ask a question and receive an AI-synthesized answer from the intent domain knowledge base. Uses an agentic approach that can search multiple times with different phrasings for comprehensive answers — distinct from `manageKnowledge`'s raw semantic search, this one synthesizes a direct answer with cited sources.
- **Read-only**: yes.
- **Use when**: you want a direct answer to a question, not a list of matching chunks to read yourself.

### System

#### 🩺 `version`
Get comprehensive system health and diagnostics: version info, component health (Kubernetes, vector database, AI provider), collection statistics, and active capabilities.
- **Read-only**: yes.
- **Use when**: troubleshooting setup issues, verifying the installation, or checking what's currently configured. Ask *"Show nlp-ms status"* to invoke this.
- **📖 Full Guide**: [System Status](version.md)

## Getting Help

For troubleshooting, use the system status command:

```
Show nlp-ms status
```

This provides comprehensive diagnostics including component health, connection status, and capability summary. See the [System Status Guide](version.md) for detailed troubleshooting steps.

For MCP client setup and how to discover this tool list from within your AI assistant, see the [MCP integration guide](/docs/mcp).
