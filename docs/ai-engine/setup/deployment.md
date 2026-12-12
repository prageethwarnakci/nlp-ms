# AI Engine Deployment

**Deploy the nlp-ms Engine to Kubernetes using Helm chart — production-ready deployment.**

> For a local dev/contributor setup built from source instead of published artifacts, see the **[Quick Start Guide](../quick-start.md)**.

## Overview

This fork (nlp-ms) scopes the DevOps AI Toolkit Engine down to NLP-driven intent resolution. It provides:

1. **Natural Language Intent Resolution** (`resolveIntent`) — convert plain-English requests into structured IC-MS/ID-MS request bodies, resolving entities and defaults from the knowledge base
2. **Intent Dispatch** (`dispatchIntent`) — execute a resolved, confirmed intent against IC-MS/ID-MS, with `dryRun` support
3. **Knowledge Base Management** (`manageKnowledge`) — ingest, search, and delete organizational documentation
4. **Knowledge Base Q&A** (`askQueries`) — AI-synthesized answers with cited sources
5. **System Health** (`version`) — component health, vector DB, AI provider, and Kubernetes connectivity status
6. **REST API Gateway** — HTTP endpoints for all of the above

See [Tools Overview](../tools/overview.md) for full detail on each tool. Access these tools through [MCP clients](/docs/mcp) or the REST API — there is no standalone CLI in this repo.

## What You Get

- **Production Kubernetes Deployment** — Scalable deployment with proper resource management
- **Integrated Qdrant Database** — Vector database for the knowledge base (semantic search over ingested documents)
- **External Access** — Ingress configuration for team collaboration
- **Resource Management** — Proper CPU/memory limits and requests
- **Security** — RBAC and ServiceAccount configuration

## Prerequisites

- Kubernetes cluster (1.19+) with kubectl access
- Helm 3.x installed
- AI model API key (default: Anthropic, but DeepSeek is supported for the main AI provider). See [AI Model Configuration](#ai-model-configuration) for available model options.
- OpenAI API key (required for vector embeddings; this is separate from the main AI provider)
- Ingress controller (any standard controller)

## Quick Start (5 Minutes)

### Step 1: Set Environment Variables

Export your API keys and auth token:

```bash
# Required
export AI_PROVIDER="deepseek"
export AI_MODEL="deepseek-v4-flash"
export AI_PROVIDER_KEY="your-deepseek-api-token"
export OPENAI_API_KEY="sk-proj-..."
export NLP_MS_AUTH_TOKEN=$(openssl rand -base64 32)

# Ingress class - change to match your ingress controller (traefik, haproxy, etc.)
export INGRESS_CLASS_NAME="nginx"
```

### Step 2: Install the Server

Install the server using the published Helm chart:

```bash
# Set the version from https://github.com/prageethwarnak/nlp-ms/pkgs/container/nlp-ms%2Fcharts%2Fnlp-ms
export NLP_MS_VERSION="..."

helm install nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  --set ai.provider="$AI_PROVIDER" \
  --set ai.model="$AI_MODEL" \
  -f <(printf 'secrets:\n  aiProviderKey: "%s"\n  openai:\n    apiKey: "%s"\n  auth:\n    token: "%s"\n' \
    "$AI_PROVIDER_KEY" "$OPENAI_API_KEY" "$NLP_MS_AUTH_TOKEN") \
  --set ingress.enabled=true \
  --set ingress.className="$INGRESS_CLASS_NAME" \
  --set ingress.host="nlp-ms.127.0.0.1.nip.io" \
  --namespace nlp-ms \
  --wait
```

**Notes**:
- Replace `nlp-ms.127.0.0.1.nip.io` with your desired hostname for external access.
- **Secrets stay off the command line.** While `helm` runs, every argument is readable by other users on the same host or CI runner (`ps`, `/proc/<pid>/cmdline`), so a secret passed as `--set secrets.auth.token="$NLP_MS_AUTH_TOKEN"` is exposed. The command above hands the secret values to Helm through a values file instead: `-f <(printf ...)` is a process substitution, which gives Helm a file descriptor (`/dev/fd/63` in bash, `/dev/fd/11` in zsh) that holds the YAML. `printf` is a shell builtin, so no process has the values as arguments. Run it in bash or zsh: a POSIX `sh` such as dash stops with `Syntax error: "(" unexpected`. The values go into the YAML between double quotes, so one that holds a `"`, a `\` or a line break breaks or changes it (a `"` fails with `Error: failed to parse /dev/fd/63`, a `\` is read as an escape and changes the value, and a line break is silently folded into a space); the keys and tokens in this guide, and `openssl rand -base64 32`, do not hold those. For a value that might, build the file with `jq`, which quotes all of them, and export the variable so that `jq` reads it from its environment: `-f <(jq -n '{secrets: {auth: {token: env.NLP_MS_AUTH_TOKEN}}}')`. Helm still stores the values you pass in the release record (a Secret in the release's namespace; `helm get values` shows them), whichever way they reach it.
- For enhanced security, create a secret named `nlp-ms-secrets` yourself with keys `anthropic-api-key` (or `ai-provider-key` for a non-Anthropic provider), `openai-api-key`, and `auth-token`, and leave the `-f <(printf ...)` line out of the Helm command above (the chart then renders no Secret and reads yours): the value never passes through Helm. Create it from a file descriptor rather than with `--from-literal`, which puts the value in `kubectl`'s arguments:

  ```bash
  kubectl create namespace nlp-ms
  kubectl --namespace nlp-ms create secret generic nlp-ms-secrets \
    --from-env-file=<(printf '%s=%s\n' \
      ai-provider-key "$AI_PROVIDER_KEY" openai-api-key "$OPENAI_API_KEY" auth-token "$NLP_MS_AUTH_TOKEN")
  ```

  An empty value is allowed (`key=` gives an empty entry), and a value with `=`, quotes, `#`, `$` or `\` in it is stored as it is; a line break or carriage return is not (`kubectl` reads the file line by line, so the text after a newline is dropped when it is blank or starts with `#`, and otherwise becomes another entry, possibly with a value copied from `kubectl`'s own environment; a carriage return is stripped), and a value that is not valid UTF-8, or a line of 64 KiB or more, fails or empties the Secret. Tokens and API keys are single lines. For a value that is not, use `--from-file=<key>=/dev/stdin` as below, which stores the bytes as they are. For one key from a variable, `printf %s "$NLP_MS_AUTH_TOKEN" | kubectl --namespace nlp-ms create secret generic nlp-ms-secrets --from-file=auth-token=/dev/stdin` works too.
- For all available configuration options, see the [Helm values file](https://github.com/prageethwarnak/nlp-ms/blob/main/charts/values.yaml).
- **Global annotations**: Add annotations to all Kubernetes resources using `annotations` in your values file (e.g., for [Reloader](https://github.com/stakater/Reloader) integration: `reloader.stakater.com/auto: "true"`).
- **Custom endpoints** (OpenRouter, self-hosted): See [Custom Endpoint Configuration](#custom-endpoint-configuration) for environment variables, then use `--set` or values file with `ai.customEndpoint.enabled=true` and `ai.customEndpoint.baseURL`.
- **Observability/Tracing**: Add tracing environment variables via `extraEnv` in your values file. See [Observability Guide](../operations/observability.md) for complete configuration.
- **Git-backed knowledge sources**: to sync a Git repository's Markdown content into the knowledge base on a schedule, configure `knowledgeSync.enabled=true` and `knowledgeSync.sources[]` in your values file — an in-repo CronJob worker handles this natively (no separate controller install needed). See `knowledgeSync` in the [Helm values file](https://github.com/prageethwarnak/nlp-ms/blob/main/charts/values.yaml) for the full source schema.

### Step 3: Connect a Client

With the server running, connect using your preferred access method:

- **[MCP Client Setup](/docs/mcp)** — Connect via MCP protocol from Claude Code, Cursor, or other MCP clients
- **REST API** — Call the HTTP endpoints directly for terminal and CI/CD use — no separate CLI is shipped in this repo

## AI Model Configuration

nlp-ms supports multiple AI models. Choose your provider by setting the `AI_PROVIDER` environment variable, and your model by setting `AI_MODEL`.

**In a Helm deployment, `ai.model` decides the model.** The chart always sets the server's `AI_MODEL` from `ai.model`, and `claude-haiku-4-5-20251001` when `ai.model` is empty (`charts/templates/deployment.yaml`). A set `AI_MODEL` wins over the provider's own default, so without `ai.model` the server is given `claude-haiku-4-5-20251001` whatever `ai.provider` is, except `host`, which returns before it resolves a model and ignores it. On `anthropic`, `anthropic_opus` and `anthropic_haiku` that runs Claude Haiku 4.5. On the other providers the server passes that Claude model id to the provider's API as the model name. It is not one of those providers' own models (for example `deepseek-v4-flash` on `deepseek`), so it is usually not valid there. A `custom` OpenAI-compatible gateway is the exception if it serves that id. Set `ai.model` (for example `--set ai.model=claude-opus-4-6`) to the model you want on that provider.

### Model Requirements

All AI models must meet these minimum requirements:
- **Context window**: 200K+ tokens (`askQueries`'s agentic multi-search loop and `resolveIntent`'s entity resolution can accumulate large context)
- **Output tokens**: 8K+ tokens (for YAML generation and policy creation)
- **Function calling**: Required for MCP tool interactions

### Available Models

The Model column is the provider's default: what the server uses when `AI_MODEL` is not set, as in a local run. It is not what a Helm deployment runs, because the chart always sets `AI_MODEL` (see above). The exception is the three Anthropic names (`anthropic`, `anthropic_haiku` and `anthropic_opus`): without `AI_MODEL` a local run uses `claude-3-5-haiku` for all three, not the model listed here.

| Provider | Model | AI_PROVIDER | API Key Required | Recommended |
|----------|-------|-------------|------------------|-------------|
| **Anthropic** | Claude Haiku 4.5 | `anthropic_haiku` | `ANTHROPIC_API_KEY` | Yes |
| **Anthropic** | Claude Opus 4.6 | `anthropic_opus` | `ANTHROPIC_API_KEY` | Yes |
| **Anthropic** | Claude Sonnet 4.5 | `anthropic` | `ANTHROPIC_API_KEY` | Yes |
| **AWS** | Amazon Bedrock | `amazon_bedrock` | AWS credentials ([see setup](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-files.html)) | Yes |
| **GitHub Copilot** | Claude Sonnet 4.6 (default) | `copilot` | `AI_PROVIDER_KEY` (a `gho_`/`ghu_` GitHub token — unofficial integration, see notes below) | Yes, if you already have a Copilot subscription |
| **Google** | Gemini 3 Pro | `google` | `AI_PROVIDER_KEY` | Yes (might be slow) |
| **Google** | Gemini 3 Flash | `google_flash` | `AI_PROVIDER_KEY` | Yes (preview) |
| **Host** | Host Environment LLM | `host` | None (uses host's AI) | Yes (if supported) |
| **Moonshot AI** | Kimi K2 | `kimi` | `AI_PROVIDER_KEY` | Yes |
| **Moonshot AI** | Kimi K2 Thinking | `kimi_thinking` | `AI_PROVIDER_KEY` | Yes (might be slow) |
| **OpenAI** | GPT-5.1 Codex | `openai` | `AI_PROVIDER_KEY` | No * |
| **DeepSeek** | DeepSeek V4 Flash | `deepseek` | `AI_PROVIDER_KEY` | No * |
| **xAI** | Grok-4 | `xai` | `AI_PROVIDER_KEY` | No * |

\* **Note**: These models may not perform as well as other providers for complex DevOps reasoning tasks.

**GitHub Copilot notes**: This is an unofficial integration — it sends requests to `api.githubcopilot.com` with VS Code-style headers, mirroring the approach used by other third-party tools. It may break without notice if GitHub changes the API, and you should review Copilot's terms for your subscription tier before deploying. Only `gho_*` (OAuth, from `gh auth token`) and `ghu_*` (GitHub App) tokens are supported — Personal Access Tokens (`github_pat_*`, `ghp_*`) are rejected by `api.githubcopilot.com`. The model you pick determines which of Copilot's API surfaces gets used internally (Anthropic-compatible for `claude-*` models, OpenAI Responses API for `gpt-5*` models, OpenAI Chat Completions for everything else) — this is handled automatically, no extra configuration needed. Per-model reliability varies by account and changes over time; verify your chosen model works before relying on it in production.

### Models Not Supported

| Provider | Model | Reason |
|----------|-------|--------|
| **DeepSeek** | DeepSeek V3.2 (`deepseek-chat`) | 128K context limit insufficient for heavy workflows |
| **DeepSeek** | DeepSeek R1 (`deepseek-reasoner`) | 64K context limit insufficient for most workflows |

**Note — this table is about specific older DeepSeek models, not the provider as a whole**: the two rows above (V3.2, R1) are excluded for their own 128K/64K context limits, found via integration testing on the pre-fork upstream toolkit, specifically for the Kyverno-policy-generation feature this fork has since removed. This is a different model than "DeepSeek V4 Flash" (`deepseek`) in the Available Models table above, which is what "Recommended split setup" below refers to — read together, the two tables aren't in conflict, but say so explicitly here since a reader skimming either table alone previously had reason to read them as contradictory.

### Helm Configuration

Set AI provider and model in your Helm values:

```yaml
ai:
  provider: anthropic_haiku  # or anthropic, anthropic_opus, google, etc.
  model: claude-haiku-4-5-20251001  # decides the model; empty means this same Haiku 4.5 default, for any provider

secrets:
  anthropic:
    apiKey: "your-api-key"
```

Or on the command line, with the key in a values file from process substitution rather than in `--set` (see [Step 2](#step-2-install-the-server) for why):

```bash
helm install nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  --set ai.provider=anthropic_haiku \
  --set ai.model=claude-haiku-4-5-20251001 \
  -f <(printf 'secrets:\n  anthropic:\n    apiKey: "%s"\n' "$ANTHROPIC_API_KEY") \
  # ... other settings
```

**AI Keys Are Optional**: The MCP server starts successfully without AI API keys. The **REST API Gateway** works without AI. AI-powered tools (`resolveIntent`, `askQueries`) require AI keys (unless using the `host` provider) and will show helpful error messages when accessed without configuration.
 
**Recommended split setup**:
- Main AI provider: `AI_PROVIDER=deepseek` with the DeepSeek token configured through `secrets.aiProviderKey`, and the model set with `ai.model` (for example `--set ai.provider=deepseek --set ai.model=deepseek-v4-flash`; without `ai.model` the chart sets `AI_MODEL` to its Claude Haiku default)
- Embeddings provider: `EMBEDDINGS_PROVIDER=openai` with `OPENAI_API_KEY`
- This keeps chat/tool reasoning and semantic search on separate providers

## Plugin Discovery

The MCP server discovers plugins from the chart-generated `plugins.json` file at `/etc/nlp-ms/plugins.json`.

If you are running outside Kubernetes, set `NLP_MS_PLUGINS_CONFIG` to the same JSON array instead:

```bash
export NLP_MS_PLUGINS_CONFIG='[
  {
    "name": "agentic-tools",
    "url": "http://localhost:8080",
    "required": true
  }
]'
```

For Helm deployments, define plugins in `values.yaml` under `plugins:`. The chart will deploy the plugin service when `image` and `port` are set, or register an external plugin when `endpoint` is set.

### Plugin listen port

`plugins.<name>.port` is the port the plugin container listens on. For every plugin the chart deploys (every plugin with an `image`) the chart uses the value for the container's `containerPort`, the liveness and readiness probes, the Service `port` and `targetPort`, the plugin URL it gives the MCP server (`plugins.json` and the `http://<release>-<name>...:<port>` addresses), and, since GitHub issue #505, the container's `PORT` environment variable. The built-in `agentic-tools` image reads `process.env.PORT` and falls back to `8080` (the `PORT` constant in `packages/agentic-tools/src/index.ts`), so changing `plugins.agentic-tools.port` moves the process, the probes and the Service together. The value is the whole number from 1 to 65535 that the chart already checks (an invalid one fails the render and names the value).

| Setup | What to do |
|-------|------------|
| Built-in `agentic-tools`, any port | Set `plugins.agentic-tools.port`. Nothing else is needed. |
| Your own plugin image | Set `plugins.<name>.port` to the port your image listens on. The image must read `PORT` for the chart's value to take effect. If your image takes its port some other way (a flag, another variable), set that under `plugins.<name>.env` to the same number (the chart has no `args` field). |
| An image that must keep its own `PORT` | Set `PORT` under `plugins.<name>.env`. It replaces the one the chart sets (the chart does not add a second `PORT`), and then `plugins.<name>.port` must be the number you set there, because the probes and the Service use `port`. |

For example, to move `agentic-tools` to port 9090:

```yaml
plugins:
  agentic-tools:
    port: 9090
```

Check what the chart rendered with `helm template <release> charts --set plugins.agentic-tools.port=9090 --show-only templates/plugin-deployment.yaml`. The container shows `containerPort: 9090`, probes on `port: 9090`, and this `env` block:

```yaml
        env:
        - name: PORT
          value: "9090"
        - name: QDRANT_URL
          value: "http://<release>-qdrant.<namespace>.svc.cluster.local:6333"
```

Two details:

- **`env` wins over `envFrom`.** The chart cannot read a ConfigMap or Secret at render time, so a `PORT` inside an `envFrom` source does not stop the chart setting its own. Kubernetes gives `env` precedence over `envFrom`, so the chart's `PORT` wins, which keeps the process on the port the probes and the Service use. To use another port, change `plugins.<name>.port`, or set `PORT` in `env`.
- **`plugins.agentic-tools.env` renders.** Before the fix for GitHub issue #486, setting `plugins.agentic-tools.env` made `helm template` fail with a YAML parse error (the entries sat at a different indent from the chart's own `QDRANT_URL`). They now share one indent.

**Older chart versions.** Before GitHub issue #505 the chart did not set `PORT`: `plugins.<name>.port` only told the chart where to look, and the process listened on its own default (`8080` for `agentic-tools`), so any other port sent the probes and the Service to a port nothing listened on (the readiness probe failed, the Service had no ready endpoint, and the failing liveness probe restarted the container). On such a version, also give the container the same `PORT` through `envFrom` (a ConfigMap holding `PORT: "9090"`, created in the release namespace first, or the pod stays in `CreateContainerConfigError`), or keep the port at `8080`. On those versions do not use `plugins.agentic-tools.env` (issue #486).

## Embedding Provider Configuration

nlp-ms supports multiple embedding providers for semantic search over the knowledge base (used by `manageKnowledge` search and `askQueries`).

### Available Embedding Providers

| Provider | EMBEDDINGS_PROVIDER | Model | Dimensions | API Key Required |
|----------|-------------------|-------|------------|------------------|
| **Amazon Bedrock** | `amazon_bedrock` | `amazon.titan-embed-text-v2:0` | 1024 | AWS credentials |
| **Google** | `google` | `text-embedding-004` (deprecated) | 768 | `GOOGLE_API_KEY` |
| **Google** | `google` | `gemini-embedding-001` | 768 | `GOOGLE_API_KEY` |
| **OpenAI** | `openai` (default) | `text-embedding-3-small` | 1536 | `OPENAI_API_KEY` |

### Helm Configuration

Set embedding provider via `extraEnv` in your values file:

```yaml
extraEnv:
  - name: EMBEDDINGS_PROVIDER
    value: "openai"
  - name: OPENAI_API_KEY
    valueFrom:
      secretKeyRef:
        name: nlp-ms-secrets
        key: openai-api-key
```

**Notes:**
- **Recommended for this project**: use `AI_PROVIDER=deepseek` (with `ai.model=deepseek-v4-flash`) for the main LLM and `EMBEDDINGS_PROVIDER=openai` for semantic search
- **Mixed Providers**: The AI provider and embedding provider are independent; you can mix them as needed
- **Embedding Support**: `OPENAI_API_KEY` is the expected key for OpenAI embeddings in this codebase

## Custom Endpoint Configuration

You can configure custom OpenAI-compatible endpoints for AI models. This enables using alternative providers like OpenRouter, self-hosted models, or air-gapped deployments.

### In-Cluster Ollama Example

Deploy with a self-hosted Ollama service running in the same Kubernetes cluster:

**Create a `values.yaml` file:**
```yaml
ai:
  provider: openai
  model: "llama3.3:70b"  # Your self-hosted model
  customEndpoint:
    enabled: true
    baseURL: "http://ollama-service.default.svc.cluster.local:11434/v1"

secrets:
  customLlm:
    apiKey: "ollama"  # Ollama doesn't require authentication
  openai:
    apiKey: "your-openai-key"  # Used only for embeddings
```

**Install with custom values:**
```bash
helm install nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  --values values.yaml \
  --create-namespace \
  --namespace nlp-ms \
  --wait
```

### Other Self-Hosted Options

**vLLM (Self-Hosted):**
```yaml
ai:
  provider: openai
  model: "meta-llama/Llama-3.1-70B-Instruct"
  customEndpoint:
    enabled: true
    baseURL: "http://vllm-service:8000/v1"

secrets:
  customLlm:
    apiKey: "dummy"  # vLLM may not require authentication
  openai:
    apiKey: "your-openai-key"
```

**LocalAI (Self-Hosted):**
```yaml
ai:
  provider: openai
  model: "your-model-name"
  customEndpoint:
    enabled: true
    baseURL: "http://localai-service:8080/v1"

secrets:
  customLlm:
    apiKey: "dummy"
  openai:
    apiKey: "your-openai-key"
```

### OpenRouter Example

OpenRouter provides access to 100+ LLM models from multiple providers:

```yaml
ai:
  provider: openai
  model: "anthropic/claude-3.5-sonnet"
  customEndpoint:
    enabled: true
    baseURL: "https://openrouter.ai/api/v1"

secrets:
  customLlm:
    apiKey: "sk-or-v1-your-key-here"
  openai:
    apiKey: "your-openai-key"  # Still needed for embeddings
```

**Note**: OpenRouter does not support embedding models. Use OpenAI, Google, or Amazon Bedrock for embeddings.

Get your OpenRouter API key at [https://openrouter.ai/](https://openrouter.ai/)

### Important Notes

- **Context window**: 200K+ tokens recommended
- **Output tokens**: 8K+ tokens minimum
- **Function calling**: Must support OpenAI-compatible function calling

**Testing Status:**
- Validated with OpenRouter (alternative SaaS provider)
- Not yet tested with self-hosted Ollama, vLLM, or LocalAI
- We need your help testing! Report results via [GitHub Issues](https://github.com/prageethwarnak/nlp-ms/issues)

**Notes:**
- OpenAI API key is still required for vector embeddings (Qdrant operations)
- If model requirements are too high for your setup, please open an issue
- Configuration examples are based on common patterns but not yet validated

## TLS Configuration

To enable HTTPS, add these values (requires [cert-manager](https://cert-manager.io/) with a ClusterIssuer):

```yaml
ingress:
  tls:
    enabled: true
    clusterIssuer: letsencrypt  # Your ClusterIssuer name
```

Then update your `.mcp.json` URL to use `https://`.

## Web UI Visualization

Enable rich visualizations by connecting to a separately-deployed DevOps AI Web UI instance.

When configured, the `version` tool includes a `visualizationUrl` field in responses that opens interactive visualizations (system status, vector DB collections, AI/embedding config, Kubernetes health) in your browser.

### Configuration

Add the Web UI base URL to your Helm values:

```yaml
webUI:
  baseUrl: "https://your-web-ui.example.com"  # Your Web UI instance URL
```

Or via `--set`:

```bash
helm install nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  --set webUI.baseUrl="https://your-web-ui.example.com" \
  # ... other settings
```

### Feature Toggle Behavior

- **Not configured** (default): `version` responses contain only text summaries. No `visualizationUrl` field is included.
- **Configured**: `version` responses include a `visualizationUrl` field (format: `{baseUrl}/v/{sessionId}`) that opens the visualization in the Web UI.

### Example Response

When `webUI.baseUrl` is configured, `version` responses include a field like:

```json
"visualizationUrl": "https://your-web-ui.example.com/v/ver-1783832291853-52ed2059"
```

This URL opens an interactive visualization of the system status in the Web UI.

## Gateway API (Alternative to Ingress)

For Kubernetes 1.26+, you can use **Gateway API v1** for advanced traffic management with role-oriented design (platform teams manage Gateways, app teams create routes).

### When to Use

**Use Gateway API when:**
- Running Kubernetes 1.26+ with Gateway API support
- Need advanced routing (weighted traffic, header-based routing)
- Prefer separation of infrastructure and application concerns

**Use Ingress when:**
- Running Kubernetes < 1.26
- Simpler requirements met by Ingress features

### Prerequisites

- Kubernetes 1.26+ cluster
- Gateway API CRDs installed: `kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.4.1/standard-install.yaml`
- Gateway controller running (Istio, Envoy Gateway, Kong, etc.)
- Existing Gateway resource created by platform team (reference pattern)

### Quick Start (Reference Pattern - RECOMMENDED)

Reference an existing platform-managed Gateway:

```bash
helm install nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  -f <(printf 'secrets:\n  anthropic:\n    apiKey: "%s"\n  openai:\n    apiKey: "%s"\n  auth:\n    token: "%s"\n' \
    "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY" "$NLP_MS_AUTH_TOKEN") \
  --set ingress.enabled=false \
  --set gateway.name="cluster-gateway" \
  --set gateway.namespace="gateway-system" \
  --namespace nlp-ms \
  --wait
```

### Configuration Reference

```yaml
# Reference pattern (RECOMMENDED)
gateway:
  name: "cluster-gateway"           # Existing Gateway name
  namespace: "gateway-system"       # Gateway namespace (optional)
  timeouts:
    request: "3600s"                # SSE streaming timeout
    backendRequest: "3600s"

# Creation pattern (development/testing only)
gateway:
  create: true                      # Create Gateway (NOT for production)
  className: "istio"                # GatewayClass name
```

### Complete Guide

See **[Gateway API Deployment Guide](gateway-api.md)** for:
- Platform team Gateway setup (HTTP and HTTPS)
- Application team deployment steps
- Cross-namespace access (ReferenceGrant)
- Development/testing creation pattern
- Troubleshooting and verification
- Migration from Ingress

## Next Steps

Once the server is running:

### 1. Explore Tools
- **[Tools Overview](../tools/overview.md)** — Complete guide to all available tools, how they work together, and recommended usage flow

### 2. Enable Observability (Optional)
- **[Observability Guide](../operations/observability.md)** — Distributed tracing with OpenTelemetry for debugging workflows, measuring AI performance, and monitoring Kubernetes operations

### 3. Production Considerations
- Consider backup strategies for vector database content (the knowledge base)
- Review [TLS Configuration](#tls-configuration) for HTTPS

## Support

- **Bug Reports**: [GitHub Issues](https://github.com/prageethwarnak/nlp-ms/issues)
