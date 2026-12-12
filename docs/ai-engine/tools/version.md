---
sidebar_position: 10
---

# System Status Guide

**Quick diagnostics and health check for your nlp-ms installation.**

## Prerequisites

Before using this guide, complete the [Deployment Guide](../setup/deployment.md).

## Overview

**What it does**: Provides comprehensive system diagnostics including version info, component health, connection status, and capability summary.

**Use when**: Troubleshooting setup issues, verifying installation, or checking what features are available.

## Usage Example

```md
User: Show nlp-ms status
```

```md
Agent: [Uses mcp__nlp-ms__version]

**System Health: ✅ Healthy**

| Component   | Status                          |
|-------------|---------------------------------|
| Version     | 1.0.0                           |
| Kubernetes  | Connected (v1.34.0, in-cluster) |
| AI Provider | Anthropic (claude-haiku-4-5)    |
| Vector DB   | Connected                       |
| Embedding   | OpenAI text-embedding-3-small   |
| Kyverno     | v1.16.1 (ready)                 |
| Tracing     | OTLP → Jaeger                   |

**Collections**

| Collection    | Status   | Documents |
|---------------|----------|-----------|
| knowledgeBase | ✅ Ready | 156       |
| capabilities  | ⚠️ Not created | -   |
| patterns      | ⚠️ Not created | -   |
| policies      | ⚠️ Not created | -   |
| resources     | ⚠️ Not created | -   |

**Active Capabilities**

- Semantic search
- Kubernetes integration
- Kyverno policy generation

> **Note**: The underlying health check (`summary.capabilities` in `src/tools/version.ts`)
> can still report `policy-intent-management`, `capability-scanning`, and
> `ai-recommendations` flags when Vector DB/embedding/Kubernetes connectivity is
> healthy — these are infra-readiness signals left over from before `manageOrgData`
> was removed (2026-07-11), not indicators that those tools are callable. This
> fork does not register any tool that uses them.

📊 **View visualization**: http://localhost:3000/v/ver-...
```

**What happened behind the scenes:**
- System checked connectivity to all components (Kubernetes, Vector DB, AI provider)
- Retrieved collection statistics from Qdrant
- Verified Kyverno installation and readiness
- Checked tracing configuration
- Visualization URL generated for exploring system status in Web UI

### Visualization (Optional)

The visualization URL opens an interactive dashboard showing system health, component status, and configuration details:

![Version Visualization Example](../img/version-example.png)

> **Note**: Visualization URLs require additional setup:
> - Configure `webUI.baseUrl` in your Helm values (see [Deployment Guide - Web UI Visualization](../setup/deployment.md#web-ui-visualization))
> - Install the Web UI (see [Web UI Documentation](https://devopstoolkit.ai/docs/ui))

## Troubleshooting Common Issues

### Kubernetes Not Connected

```text
| Kubernetes | ❌ Not connected |
```

**Causes:**
- `KUBECONFIG` environment variable not set
- Kubeconfig file doesn't exist or is invalid
- Cluster is unreachable

**Solutions:**
1. Verify kubeconfig exists: `ls $KUBECONFIG`
2. Test connectivity: `kubectl cluster-info`
3. Check the server has access to kubeconfig file

### Vector DB Not Connected

```text
| Vector DB | ❌ Not connected |
```

**Causes:**
- Qdrant service not running
- Wrong `QDRANT_URL` configuration
- Network connectivity issues

**Solutions:**
1. Verify Qdrant is running: `kubectl get pods -n nlp-ms | grep qdrant`
2. Check `QDRANT_URL` environment variable
3. Test connectivity: `curl $QDRANT_URL/collections`

### Collections Not Created

```text
| capabilities | ⚠️ Not created |
```

**Causes:**
- Capability scan hasn't been run yet
- Vector DB connectivity issues

**Solutions:**

`version`'s health report still checks the capabilities/patterns/policies/resources Qdrant collections independently of any management tool, but nlp-ms no longer ships the tools that populate them (`manageOrgData` was removed 2026-07-11 — capability scanning and pattern/policy management are out of scope for this project). These four collections are expected to stay empty/not-created. The `knowledgeBase` collection is different — it's actively used by the `manageKnowledge`/`askQueries` tools and should show `✅ Ready` once you've ingested documents.

### AI Provider Issues

```text
| AI Provider | ❌ Not configured |
```

**Causes:**
- Missing API key (e.g., `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`)
- Invalid API key
- Provider service unavailable

**Solutions:**
1. Verify API key is set in environment or Helm values
2. Test API key validity with provider's API
3. Check [AI Model Configuration](../setup/deployment.md#ai-model-configuration)

### How Much of a Dependency's Error the Report Shows

Each check says why its dependency is unreachable in the dependency's own words: `error` of the Vector DB, of each collection, of the AI provider, of Kubernetes, of the capability system and of Kyverno, `reason` of the embedding service, and the capability system's `rawError`. Each of these texts is cut to one line of at most 500 characters, ending with `...(truncated)` when it was longer. Bearer tokens, URL user info and query strings, and the values of keys such as `token`, `password` or `api_key` are replaced with `***`. The Vector DB's `url`, the configured `QDRANT_URL`, is redacted the same way, so `https://user:password@qdrant:6333/?api_key=...` is reported as `https://***@qdrant:6333/?***`. The redaction is best-effort: a secret in a shape it does not recognise stays in the text, so treat the report as you would a server log (GitHub issue #385).

## See Also

- **[Deployment Guide](../setup/deployment.md)** - Server deployment and configuration
- **[Tools and Features Overview](overview.md)** - Browse all available tools
