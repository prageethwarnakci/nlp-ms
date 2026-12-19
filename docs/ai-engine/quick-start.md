---
sidebar_position: 2
---

# Quick Start

**Stand up a local dev cluster running nlp-ms and connect an AI coding assistant to it via MCP.**

This is a dev/contributor setup guide, not a product install guide. It builds and deploys **locally** from the repo you already have checked out, so you can develop against your own changes. For installing from the published v1.0.0+ container images and Helm chart instead, see the **[Deployment Guide](setup/deployment.md)**.

## Overview

**What it does**: Builds the nlp-ms server image from this repo's source, stands up a local Kind cluster, deploys it via Helm, and connects your AI coding assistant to it over MCP.

**Use when**: You're working on this repo and want a running instance to develop or test against.

**📖 Full Guide**: See [Tools Overview](tools/overview.md) for the complete tool reference and [MCP Integration](/docs/mcp) for client connection details.

## Prerequisites

- **Docker** — the image is built and loaded locally, no registry involved
- **[Kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation)** — the local Kubernetes cluster
- **kubectl** and **Helm** — cluster interaction and deployment
- **[Nushell](https://www.nushell.sh/book/installation.html)** (`nu`) — this repo's setup automation (`nlp.nu`) is written in it
- **An AI provider key** — `ANTHROPIC_API_KEY` is the zero-config path (uses `claude-3-5-haiku` natively). For other providers, set `AI_PROVIDER`, `AI_MODEL`, and `AI_PROVIDER_KEY` instead (`AI_PROVIDER` always wins over `ANTHROPIC_API_KEY` when both are set)
- **`OPENAI_API_KEY`** (optional but recommended) — used for embeddings (knowledge-base semantic search)

## Setup

From the repo root, with your credentials exported:

```bash
export ANTHROPIC_API_KEY="sk-ant-your-key-here"
export OPENAI_API_KEY="sk-proj-your-openai-key-here"

nu -c 'source nlp.nu; main setup --crossplane-enabled false --kyverno-enabled false --atlas-enabled false'
```

This single command:
1. Builds the server image from local source (`npm run build && npm pack && docker build`) and tags it `nlp-ms-dev-local:latest`
2. Creates a Kind cluster named `nlp-ms-dev` (kubeconfig written to `kubeconfig-nlp-ms-dev.yaml`, also copied to `kubeconfig.yaml`)
3. Loads the local image into the cluster (`pullPolicy: Never` — nothing is pulled from a registry)
4. Installs Traefik as the ingress controller, serving the `nginx` ingress class ([ingress-nginx is retired](./setup/deployment.md#ingress-controller))
5. Deploys the `nlp-ms-stack` Helm release (nlp-ms server + controller + agentic-tools plugin + Qdrant vector DB) into the `nlp-ms` namespace

The `--crossplane-enabled false --kyverno-enabled false --atlas-enabled false` flags skip infrastructure nlp-ms doesn't need for its own tools to function (Crossplane and Kyverno backed the deployment-recommendation/policy-enforcement features that were removed from this fork). Note that skipping Kyverno isn't the same as making it irrelevant: the `version` tool's system-health report still probes for Kyverno independently, so `kyverno.installed` will correctly show `false` here rather than being omitted. Omit the flags if you want the full upstream-parity stack instead — see `nlp.nu setup --help` for every available flag (Jaeger tracing, Grafana, CloudNativePG, etc.).

Takes a few minutes on first run (image build + cluster bring-up). Expect real build/deploy output as it runs — this isn't a silent process.

## Configure Your MCP Client

The setup script deploys with a fixed dev auth token (`my-secret-token`) and exposes the server at `http://nlp-ms.127.0.0.1.nip.io`. Create `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "nlp-ms": {
      "type": "http",
      "url": "http://nlp-ms.127.0.0.1.nip.io",
      "headers": {
        "Authorization": "Bearer my-secret-token"
      }
    }
  }
}
```

(This repo already ships `.mcp.json` with this exact configuration — you don't need to create it yourself if you're working from a checkout of this repo.)

Start your MCP client:

```bash
claude  # or your preferred MCP-enabled AI tool
```

Verify the connection by asking your assistant:

```
Show nlp-ms status
```

Real output from a live "nlp-ms" cluster, captured while writing this guide:

```json
{
  "success": true,
  "data": {
    "result": {
      "status": "success",
      "system": {
        "version": { "version": "1.23.0", "platform": "linux", "arch": "arm64" },
        "vectorDB": { "connected": true, "collections": {
          "patterns": { "exists": true, "documentsCount": 0 },
          "policies": { "exists": true, "documentsCount": 0 },
          "capabilities": { "exists": true, "documentsCount": 0 },
          "resources": { "exists": true, "documentsCount": 1081 },
          "knowledgeBase": { "exists": true, "documentsCount": 34 }
        }},
        "aiProvider": { "connected": true, "providerType": "copilot", "modelName": "gpt-5-mini" },
        "kubernetes": { "connected": true, "clusterInfo": { "version": "v1.35.0" } },
        "kyverno": { "installed": false, "reason": "Kyverno CRDs not found in cluster - Kyverno is not installed" }
      },
      "summary": { "overall": "healthy", "kubernetesAccess": "connected" }
    }
  }
}
```

(Truncated for readability — the real response includes full diagnostics for every subsystem. `kyverno.installed: false` here is expected and correct: this cluster was set up with `--kyverno-enabled false`, matching the command above.)

## Try It

| What You Want | Example Prompt | Guide |
|---|---|---|
| Resolve a natural-language intent | "Resolve this intent: create a load balancer in Sydney" | Tool: `resolveIntent` |
| Dispatch a resolved intent | "Dispatch that with the confirmation token" | Tool: `dispatchIntent` |
| Ask the knowledge base a question | "What service types are available for load balancers?" | Tool: `askQueries` |
| Ingest or search documents | "Search the knowledge base for load balancer service types" | [Knowledge Base](tools/knowledge-base.md) |
| Check system health | "Show nlp-ms status" | [System Status](tools/version.md) |

## Redeploying After Code Changes

Once the cluster is up, rebuild and redeploy just the nlp-ms image without tearing anything down:

```bash
nu -c 'source nlp.nu; main redeploy'
```

This rebuilds the image, loads it into the `nlp-ms` cluster, and restarts the deployment. Faster than a full `main setup` re-run.

## Tearing Down

```bash
nu -c 'source nlp.nu; main destroy'
```

## Next Steps

📖 **[Tools Overview →](tools/overview.md)** — Complete reference for all 5 registered MCP tools

📖 **[MCP Integration →](/docs/mcp)** — Client compatibility and configuration details
