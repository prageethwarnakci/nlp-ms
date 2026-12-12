---
sidebar_position: 1
---

# nlp-ms

**Natural-language intent resolution against an Intent Definition/Catalogue backend (IC-MS/ID-MS), plus a semantic knowledge base — accessed through AI coding assistants via MCP.** Originally forked from [dot-ai](https://github.com/vfarcic/dot-ai) and scoped down to this single mission.

---

## What is nlp-ms?

nlp-ms takes a natural-language request ("create a load balancer in Sydney") and resolves it into a structured, TMF-style Intent or IntentSpecification request ready to dispatch against an Intent Definition/Catalogue backend (IC-MS/ID-MS) — with a confirmation-token gate before anything is actually written. Alongside that, it provides a semantic knowledge base with ingestion, search, and AI-synthesized Q&A, and a system health/diagnostics tool.

Access it through [MCP](/docs/mcp) (Model Context Protocol) from any MCP-compatible AI coding assistant, or via its REST API directly.

![nlp-ms Infographic](img/index.jpeg)

## Scope

nlp-ms is focused entirely on the NLP intent-resolution stack and its supporting knowledge base. Two feature families present in the project this was originally forked from were removed:

- The deployment-recommendation, issue-remediation, and Day-2-operations family (`recommend`/`operate`/`remediate`) — removed in an earlier pivot.
- The general-purpose Kubernetes toolkit (`query`, `impact_analysis`, `manageOrgData` covering patterns/policies/capabilities, and `projectSetup`) — removed 2026-07-11, since it had no bearing on nlp-ms's actual mission.

### In Scope
- Natural-language → structured Intent/IntentSpecification resolution and dispatch (IC-MS/ID-MS)
- Knowledge base with semantic search and AI-synthesized question answering
- System health/diagnostics
- Integration with AI agents via MCP and a REST API
- Multi-provider AI model support (Claude, GPT, Gemini, DeepSeek, and others)

### Out of Scope
- Kubernetes deployment recommendations and Day-2 operations
- General-purpose Kubernetes cluster querying and blast-radius impact analysis
- Organizational pattern/policy/capability management
- Repository governance scaffolding
- Kubernetes cluster provisioning/management (delegates to existing tools)
- Application runtime monitoring (integrates with existing observability tools)

## Available Tools

The server registers 5 MCP tools. See the **[Tools Overview](tools/overview.md)** for the complete list, maintained by hand alongside the tool registry — the short version:

- **`resolveIntent`** / **`dispatchIntent`** — the core NLP intent-resolution and dispatch workflow
- **`manageKnowledge`** / **`askQueries`** — knowledge base ingestion/search and AI-synthesized Q&A
- **`version`** — system health and diagnostics

## AI Integration

Works with Claude Code, Cursor, VS Code, and any MCP-compatible coding agent via [MCP](/docs/mcp), or with any HTTP client via the REST API. Supports multiple AI providers (Claude, GPT, Gemini, DeepSeek) for flexibility and cost optimization.

## Getting Started

As of v1.0.0, this fork publishes container images (`ghcr.io/prageethwarnak/nlp-ms`, `ghcr.io/prageethwarnak/nlp-ms-agentic-tools`) and a Helm chart (`oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms`) to GHCR. See the **[Deployment Guide](setup/deployment.md)** to install from these published artifacts, or the **[Quick Start Guide](quick-start.md)** for a local dev-cluster setup built from source.

## Documentation

### Getting Started
- **[Quick Start Guide](quick-start.md)** — Local dev-cluster setup
- **[Tools Overview](tools/overview.md)** — All 5 registered MCP tools
- **[MCP Integration](/docs/mcp)** — Connecting an AI coding assistant

### Feature Guides
- **[Knowledge Base](tools/knowledge-base.md)** — Semantic search and Q&A over documentation
- **[System Status](tools/version.md)** — Health checks and diagnostics
