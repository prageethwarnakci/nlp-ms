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

## Pod Security Context and Resources

Every pod the chart's own templates render sets a `securityContext`, the Jobs and CronJobs have resource requests and limits, and what the server and the KB-sync pods write to the node's disk is bounded (GitHub issue #425). Before, no pod set a `securityContext` and the image ran as root, the migrate Job included: it runs whenever Postgres is configured, even with `auditRetention.enabled=false`. The server, Redis and `agentic-tools` already had requests and limits; the Jobs, CronJobs and the CNPG pods had none. The Job the server creates for each knowledge ingest is not a pod the chart renders: it gets the same security context, and resources of its own, through three environment variables of the server (GitHub issue #584, see [The knowledge ingestion Job](#the-knowledge-ingestion-job)). The pods this section does not cover are listed under [Not covered](#not-covered).

### What each pod runs as

| Pod | Runs as | Root filesystem | Paths it writes | Values |
|-----|---------|-----------------|-----------------|--------|
| Server, audit-retention CronJob, migrate Job, KB-reconcile CronJob, KB-sync CronJobs and hook Jobs, and the knowledge ingestion Job the server creates for each ingest (the `nlp-ms` image) | UID and GID `10001` (user `nlp-ms`, the image's `USER`) | read-only | server: `/app/sessions`, `/app/tmp`, `/app/eval`, `/tmp`; KB-sync: `/tmp`; the others, the ingest Job among them: none (the ingest Job needs no `emptyDir` or other writable volume: the manifest adds no volume but the optional read-only corporate-CA `ConfigMap` mount, and it mounts no ServiceAccount token, `automountServiceAccountToken: false`, see [The knowledge ingestion Job](#the-knowledge-ingestion-job)). Each path listed is an `emptyDir` the chart mounts, with a size limit | `podSecurityContext`, `securityContext`; the chart does not render the ingest Job, so the server gets them as the env variables `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT` and `KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT` and puts them on each Job |
| Redis (`cache.enabled`) | UID `999` (user `redis` of the official image) | read-only | none (`--save ""`) | `cache.podSecurityContext`, `cache.securityContext` |
| `agentic-tools` plugin | UID and GID `10001` (user `appuser` of its image) | writable | `$HOME/.kube`, kubectl's cache | `plugins.agentic-tools.podSecurityContext`, `plugins.agentic-tools.securityContext` |
| Other plugins, local embeddings | the image's own user | writable | the image's | `pluginDefaults.*` (or `plugins.<name>.*`), `localEmbeddings.podSecurityContext`, `localEmbeddings.securityContext` |
| CNPG Postgres | the operator's: non-root `postgres`, read-only root filesystem | read-only | its volumes | none: the operator applies its own, and the chart sets nothing on the `Cluster` |
| Qdrant | the subchart's: UID `1000`, GID `2000`, volumes group `3000` by `fsGroup` | read-only | its volumes | `qdrant.podSecurityContext`, `qdrant.containerSecurityContext`, `qdrant.updateVolumeFsOwnership` |

The `nlp-ms` image pods get these defaults. They set each field the Pod Security Standards `restricted` profile asks of a container: non-root, no privilege escalation, every capability dropped, the runtime's default seccomp profile. (Redis, `agentic-tools` and the Qdrant StatefulSet set the same four, Qdrant through `qdrant.*` values, see "Qdrant and its volumes" below. A Kind cluster with a namespace labelled `pod-security.kubernetes.io/enforce=restricted` admitted the Qdrant pod, GitHub issue #585; no cluster has admitted the others under that profile yet.)

```yaml
podSecurityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  seccompProfile:
    type: RuntimeDefault
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop:
      - ALL
```

The ids are the image's numeric `USER 10001:10001` (see the `Dockerfile`), numeric so that Kubernetes can check `runAsNonRoot` from the image alone. Change them here only together with it. The server checks at startup that its session directory (`NLP_MS_SESSION_DIR`, `/app/sessions`) is writable and exits with `FATAL: Session directory is not writable: /app/sessions` if not, which is why the chart mounts an `emptyDir` there, and over `/app/tmp` and `/app/eval` (the debug files and the evaluation datasets `DEBUG_NLP_MS=true` writes) and `/tmp`, whether or not the root filesystem is read-only. If you move `NLP_MS_SESSION_DIR` to another path with `extraEnv`, nothing is mounted there: set `securityContext.readOnlyRootFilesystem` to `false`.

The plugins and the local-embeddings service run images the chart does not build, so they get a hardening set that suits most images, from `pluginDefaults` and `localEmbeddings`:

```yaml
pluginDefaults:
  podSecurityContext:
    seccompProfile:
      type: RuntimeDefault
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop:
        - ALL
      add:
        - NET_BIND_SERVICE     # for an image that runs as root and listens below 1024
```

No user ID and no read-only root filesystem are forced on them. The set breaks an image that starts as root and drops privileges itself, because it cannot start with every capability dropped: the official Redis image, run as root with every capability dropped, exits with `setpriv: setresuid failed: Operation not permitted`, which is why the Redis pod runs as UID `999` from the start.

A plugin merges what it sets into these defaults, key by key: maps merge, a list replaces the default list, a key set to `null` is removed, and a context set to `null` renders none for that plugin. So the fix for such an image is to say only what it needs, here for a plugin named `my-company-tools`:

```yaml
plugins:
  my-company-tools:
    securityContext:
      capabilities:
        add: [SETUID, SETGID]
```

The chart renders (the pod context from `pluginDefaults` as it is):

```yaml
      securityContext:
        seccompProfile:
          type: RuntimeDefault
      containers:
      - name: "my-company-tools"
        image: "myregistry/my-tools:1.0.0"
        imagePullPolicy: "IfNotPresent"
        securityContext:
          allowPrivilegeEscalation: false
          capabilities:
            add:
            - SETUID
            - SETGID
            drop:
            - ALL
```

The list replaced `NET_BIND_SERVICE`: name it again if the image listens below 1024. (With the official Redis image as root, `SETUID` and `SETGID` were enough in a `docker run` with every other capability dropped and no-new-privileges.) `securityContext: null` renders no container context for that plugin, and `securityContext: {}` is the same as not setting it.

`NET_BIND_SERVICE` is there for an image that runs as root. Shown with `docker run` on a runtime that keeps low ports privileged (`net.ipv4.ip_unprivileged_port_start` at 1024, as on containerd 1.x by default), every run with no-new-privileges and a process that binds port 80:

| Process | Capabilities | Result |
|---------|--------------|--------|
| root | every one dropped | `EACCES` |
| root | every one dropped, `NET_BIND_SERVICE` added | bound |
| UID 10001 | every one dropped | `EACCES` |
| UID 10001 | every one dropped, `NET_BIND_SERVICE` added | `EACCES`: a process that is not root gets no use of an added capability |
| UID 10001 | every one dropped, the sysctl `net.ipv4.ip_unprivileged_port_start` at 0 | bound |

So `agentic-tools`, which runs as UID 10001 on port 8080, adds no capability. For a non-root image on a port below 1024 (or `plugins.agentic-tools.port` below 1024), set the sysctl in the pod, which Kubernetes lists among its safe sysctls (since 1.22): `podSecurityContext: {sysctls: [{name: net.ipv4.ip_unprivileged_port_start, value: "0"}]}`.

The `agentic-tools` root filesystem is left writable on purpose: `kubectl` writes its discovery cache under `$HOME/.kube`. With a read-only root filesystem `kubectl get` and `kubectl apply --validate=false` ran against a fake API server with nothing on stderr (the plugin fails a call on any stderr that is not a warning), but `kubectl apply` with OpenAPI validation could not be tried there. Set `plugins.agentic-tools.securityContext.readOnlyRootFilesystem=true` where you can check that.

### Qdrant and its volumes

The Qdrant StatefulSet is the vendored subchart's (`charts/charts/qdrant-*.tgz`), and the chart hardens it through `qdrant.*` values (GitHub issue #585). The subchart already runs the container as UID `1000` and GID `2000`, non-root, without privilege escalation and with a read-only root filesystem, and gives the pod `fsGroup: 3000`. The chart adds the two fields the `restricted` profile still asked for and switches off the subchart's root init container:

```yaml
qdrant:
  containerSecurityContext:
    capabilities:
      drop: [ALL]
  podSecurityContext:
    seccompProfile:
      type: RuntimeDefault
  updateVolumeFsOwnership: false   # the subchart's default is true
```

Helm merges the two maps into the subchart's defaults key by key, so one key can be set or removed on its own. A key set to `null` comes out of the subchart's template as `null` (for example `capabilities: null`), which the API server reads as unset. A container you add with `qdrant.sidecarContainers` is rendered as you give it: the subchart applies `qdrant.containerSecurityContext` to the Qdrant container only, so a sidecar needs a `restricted` `securityContext` of its own (the pod's seccomp profile reaches it, nothing else does).

**Why the init container is gone.** With `updateVolumeFsOwnership: true` the subchart adds an init container, `ensure-dir-ownership`, that runs `chown -R 1000:3000 /qdrant/storage /qdrant/snapshots` so that a volume written by an earlier root-run Qdrant is usable. It has no `securityContext`, and the image starts as root (`docker image inspect qdrant/qdrant:v1.15.5` shows `User: "0:0"`), so it ran as root with the default capability set. It cannot be hardened: as root with every capability dropped its `chown` fails (`chown: changing ownership of '/qdrant/storage': Operation not permitted`, shown with `docker run --cap-drop ALL`). The pod relies on `fsGroup: 3000` instead. For a volume whose driver applies it, the kubelet sets that group on the volume's files with group read and write, and the setgid bit on directories, which is enough for UID `1000`.

**What was run.** On a Kind cluster (v1.35.0) with the namespace labelled `pod-security.kubernetes.io/enforce=restricted`, the StatefulSet rendered with the subchart's own defaults could not create its pod:

```text
pods "sc-qdrant-0" is forbidden: violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "ensure-dir-ownership" must set securityContext.allowPrivilegeEscalation=false), unrestricted capabilities (containers "ensure-dir-ownership", "qdrant" must set securityContext.capabilities.drop=["ALL"]), runAsNonRoot != true (pod or container "ensure-dir-ownership" must set securityContext.runAsNonRoot=true), seccompProfile (pod or containers "ensure-dir-ownership", "qdrant" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
```

With the chart's defaults the same namespace admitted the pod without a warning, it became Ready on the cluster's default `standard` storage, and `kubectl exec` showed what the container runs with:

```text
uid=1000 gid=2000 groups=2000,3000
CapEff:	0000000000000000
CapBnd:	0000000000000000
NoNewPrivs:	1
Seccomp:	2
touch: cannot touch '/should-fail': Read-only file system
```

Through a port-forward it created a collection, upserted a point and made a snapshot (to `/qdrant/snapshots`), and after `kubectl delete pod sc-qdrant-0` the new pod counted that point (`{"result":{"count":1},...}`). On that cluster's volume, `/qdrant/storage` is `drwxrwxrwx root:root` (the local-path provisioner makes its directories world-writable), so this run does not show `fsGroup` applied to the data volume. That was shown with `docker run` (UID `1000`, group `3000` added, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only`, Docker's default seccomp profile) on a volume left the way `fsGroup` leaves one (`root:3000`, mode `2770`): Qdrant started, created a collection and a snapshot, and kept its points over a restart, and the same over data an earlier root-run Qdrant had written once that data's group was set to `3000`. It was not run against a CSI driver that applies `fsGroup` to a PersistentVolumeClaim.

**Storage that does not apply `fsGroup`.** An NFS or CSI volume whose driver leaves ownership alone gives a fresh volume that UID `1000` cannot write. On a Kind `hostPath` volume owned by `root:root` (mode `0755`) the default pod crash-loops:

```text
$ kubectl logs -n <namespace> sc-qdrant-0
Error: Service internal error: Failed to write file: Permission denied (os error 13) at path "/qdrant/./storage/.atomicwrite5ZVNPb"
```

Where the storage lets root change ownership, set `qdrant.updateVolumeFsOwnership=true`. The init container then renders again (shown with `helm template --set qdrant.updateVolumeFsOwnership=true`):

```yaml
      initContainers:
      - name: ensure-dir-ownership
        image: "qdrant/qdrant:v1.15.5"
        command:
          - chown
          - -R
          - 1000:3000
          - /qdrant/storage
          - /qdrant/snapshots
```

On the same `hostPath` volume that pod ran, and the volume was `1000:3000` afterwards. With the init container the pod has a root container with no `securityContext`, so it no longer meets the `restricted` profile. A volume that an earlier release already chowned stays owned by `1000:3000`, so an upgrade of an existing release keeps working on any storage.

Where the storage does not let root change ownership either, the opt-in does not help: an NFS export that squashes root maps the init container's root to an unprivileged user, so its `chown -R 1000:3000` fails and the pod stays in the init container (reasoned from how root squashing works; not run). Have the storage administrator provide the volume owned by `1000:3000`, or writable by group `3000`, before the first start, and leave `qdrant.updateVolumeFsOwnership` at `false`.

### Bounded scratch space

Every `emptyDir` the chart mounts is scratch space that a restart empties, and each has a size limit; the server and the KB-sync pods also have an `ephemeral-storage` request and limit. Past a limit the kubelet evicts the pod and the Deployment or Job starts another, so a runaway writer cannot fill the node's disk. The numbers bound a runaway; they are not expected use.

| Key | Path | Default | What writes there |
|-----|------|---------|-------------------|
| `emptyDirSizeLimit.sessions` | `/app/sessions` | `256Mi` | one JSON file per `version` tool call, 3173 bytes each as measured, never pruned: about 84000 calls |
| `emptyDirSizeLimit.app-tmp` | `/app/tmp` | `1Gi` | the debug prompt and response files of `DEBUG_NLP_MS=true`, a few tens of KB per AI call (the largest prompt template is 22 KB) |
| `emptyDirSizeLimit.app-eval` | `/app/eval` | `256Mi` | one evaluation dataset line per AI call, with `DEBUG_NLP_MS=true` |
| `emptyDirSizeLimit.tmp` | `/tmp` | `256Mi` | nothing in the server |
| `knowledgeSync.tmpSizeLimit` | `/tmp` of each KB-sync pod | `2Gi` | the clone of the repository at depth 1, with its git objects: sized for a repository of up to about 1GB, an estimate that was not measured |
| `resources.limits.ephemeral-storage` | the server pod | `3Gi` | its files, logs and the four `emptyDir`s above (1.75Gi in all) |
| `knowledgeSync.resources.limits.ephemeral-storage` | each KB-sync pod | `3Gi` | its files, logs and the clone |

The server and each KB-sync pod request `256Mi` of ephemeral storage. A size is a Kubernetes quantity (`256Mi`, `1Gi`) or a number of bytes; anything else fails the render and names the key, and `null` leaves that `emptyDir` without a limit:

```text
$ helm template nlp-ms charts --set-string emptyDirSizeLimit.tmp=lots
emptyDirSizeLimit.tmp is "lots", but it must be a size such as 256Mi or 1Gi (a Kubernetes quantity: a number, with an optional suffix k, M, G, T, P, E, Ki, Mi, Gi, Ti, Pi or Ei). Set it to null for no limit.
```

(Helm prefixes it with `Error: execution error at (nlp-ms/templates/...): `.) Raise `emptyDirSizeLimit.app-tmp` and `resources.limits.ephemeral-storage` together for a long debug session: a limit below the sum of a pod's `emptyDir`s makes the pod limit trip before the volume's own.

### Check what the chart rendered

```bash
helm template nlp-ms charts --show-only templates/audit-retention-cronjob.yaml
```

The migrate Job's pod, from `kind: Job` (the `env` block is cut):

```yaml
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsGroup: 10001
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
      - name: audit-migrate
        image: "ghcr.io/prageethwarnak/nlp-ms:1.0.0"
        imagePullPolicy: "IfNotPresent"
        command: ["node", "/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/db/migrate-cli.js"]
        securityContext:
          allowPrivilegeEscalation: false
          capabilities:
            drop:
            - ALL
          readOnlyRootFilesystem: true
        resources:
          limits:
            cpu: 500m
            memory: 512Mi
          requests:
            cpu: 50m
            memory: 128Mi
```

The server's pod mounts four `emptyDir` volumes, next to the mounts it already had (`plugins-config`, and `corporate-ca` when set):

```yaml
        volumeMounts:
        - name: sessions
          mountPath: /app/sessions
        - name: app-tmp
          mountPath: /app/tmp
        - name: app-eval
          mountPath: /app/eval
        - name: tmp
          mountPath: /tmp
```

with their limits, the pod's ephemeral storage and the annotation that lets a Cluster Autoscaler move the pod (see [Upgrading](#upgrading)):

```yaml
      annotations:
        cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes: sessions,app-tmp,app-eval,tmp
```

```yaml
        resources:
          limits:
            cpu: 1000m
            ephemeral-storage: 3Gi
            memory: 2Gi
          requests:
            cpu: 200m
            ephemeral-storage: 256Mi
            memory: 512Mi
```

```yaml
      volumes:
      - name: sessions
        emptyDir:
          sizeLimit: "256Mi"
      - name: app-tmp
        emptyDir:
          sizeLimit: "1Gi"
      - name: app-eval
        emptyDir:
          sizeLimit: "256Mi"
      - name: tmp
        emptyDir:
          sizeLimit: "256Mi"
```

### Change a default

Each field is a values key, so `--set` or a values file changes one without restating the rest. That holds for the contexts of the `nlp-ms` image pods, Redis, local embeddings and `agentic-tools`, which Helm merges into the defaults above, and for any other plugin, which the chart merges into `pluginDefaults` (a list replaces the default list, as above). A key set to `null` is removed, whether or not `values.yaml` defines it, and a context set to `null` renders no block. A platform that assigns the user IDs itself and refuses a fixed one (OpenShift's restricted SCC) needs every fixed ID the chart sets removed, five keys in all (the Qdrant subchart sets IDs of its own, `qdrant.podSecurityContext` and `qdrant.containerSecurityContext`, as it did before):

```yaml
podSecurityContext:
  runAsUser: null
  runAsGroup: null
cache:
  podSecurityContext:
    runAsUser: null          # Redis, 999
plugins:
  agentic-tools:
    podSecurityContext:
      runAsUser: null        # 10001
      runAsGroup: null
```

The pods keep `runAsNonRoot: true`, which the platform satisfies with the ID it assigns. `agentic-tools` then runs as an ID its image's `/etc/passwd` lacks, so `HOME` is `/`, which it cannot write (shown with `docker run`): `kubectl` ignores an unwritable cache for `kubectl get`, as in the read-only case above. For example, the server's pod context with only the first two:

```bash
helm template nlp-ms charts --set podSecurityContext.runAsUser=null --set podSecurityContext.runAsGroup=null \
  --show-only templates/deployment.yaml
```

```yaml
      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
```

`--set podSecurityContext=null` renders no pod-level block at all. A whole `agentic-tools` context set to `null` leaves Helm without the key, and the plugin then gets `pluginDefaults` (set those to `null` too for none). A value that cannot work fails the render and names the key, so `helm install` and `helm upgrade` create nothing. Helm prefixes each message with the template, line and column that raised it (`Error: execution error at (nlp-ms/templates/...): `), cut here:

```text
$ helm template nlp-ms charts --set podSecurityContext.runAsUser=abc
podSecurityContext.runAsUser is "abc", but it must be a whole number from 0 to 2147483647 (a user or group ID).

$ helm template nlp-ms charts --set podSecurityContext.runAsUser=0
podSecurityContext.runAsUser is 0 (root), but podSecurityContext.runAsNonRoot is true: the kubelet never starts that container. Use another user ID, or set podSecurityContext.runAsNonRoot to false to run as root on purpose.

$ helm template nlp-ms charts --set securityContext.runAsUser=0
securityContext.runAsUser is 0 (root), but podSecurityContext.runAsNonRoot is true: the kubelet never starts that container. Use another user ID, or set podSecurityContext.runAsNonRoot to false to run as root on purpose.

$ helm template nlp-ms charts --set securityContext.readOnlyRootFilesystem=maybe
securityContext.readOnlyRootFilesystem is "maybe", but it must be true or false.

$ helm template nlp-ms charts --set cache.securityContext.runAsUser=abc
cache.securityContext.runAsUser is "abc", but it must be a whole number from 0 to 2147483647 (a user or group ID).
```

The root check covers the pod's and the container's contexts together, because a container's own field overrides the pod's: the third example is a container `runAsUser` of 0 under the pod's `runAsNonRoot`, and the reverse (the pod's `runAsUser` of 0 with the container's `runAsNonRoot` true) fails the same way. A value that is not a map fails too. A user or group ID may be a number or a string of digits (read as decimal) and renders as a number.

### Resources

| Key | Applies to | Default requests | Default limits |
|-----|------------|------------------|----------------|
| `resources` | server | 200m CPU, 512Mi, 256Mi ephemeral storage | 1000m CPU, 2Gi, 3Gi ephemeral storage |
| `auditRetention.resources` | audit-retention CronJob and migrate Job | 50m CPU, 128Mi | 500m CPU, 512Mi |
| `knowledgeReconcile.resources` | KB-reconcile CronJob | 50m CPU, 128Mi | 500m CPU, 1Gi |
| `knowledge.ingestionJob.resources` | the Job the server creates for each knowledge ingest | 50m CPU, 128Mi | 500m CPU, 1Gi |
| `knowledgeSync.resources` | every KB-sync CronJob and hook Job | 100m CPU, 256Mi, 256Mi ephemeral storage | 1000m CPU, 1Gi, 3Gi ephemeral storage |
| `cache.resources` | Redis | 50m CPU, 128Mi | 250m CPU, 320Mi |
| `plugins.<name>.resources` | one plugin | `agentic-tools`: 100m CPU, 128Mi | `agentic-tools`: 500m CPU, 512Mi |
| `postgres.resources` | CNPG Postgres pods | none | none |

The ingest Job's numbers are those of `knowledgeReconcile.resources`: the same image and code, one-shot work on one document. They are a bound, not a measurement (no ingest's memory has been measured), and no `ephemeral-storage` is set because the Job writes no file. The CPU request is small on purpose: ingests can run in parallel, and a Job the scheduler cannot place waits inside the ingest's 600 s default timeout. If the ingest of a very large document ends in a `Failed` Job because the container ran out of memory, raise `knowledge.ingestionJob.resources.limits.memory`; [The knowledge ingestion Job](#the-knowledge-ingestion-job) shows how.

Setting one field keeps the others:

```bash
helm template nlp-ms charts --set auditRetention.resources.limits.memory=768Mi \
  --show-only templates/audit-retention-cronjob.yaml
```

The retention CronJob's container then has:

```yaml
            resources:
              limits:
                cpu: 500m
                memory: 768Mi
              requests:
                cpu: 50m
                memory: 128Mi
```

`postgres.resources` is empty by default because the operator owns those pods: `--set postgres.resources.requests.memory=1Gi --set postgres.resources.limits.memory=1Gi` renders them as `spec.resources` of the `Cluster`. Size it for your audit volume.

### The knowledge ingestion Job

The chart runs the server in `job` ingestion mode (`KNOWLEDGE_INGESTION_MODE=job`, see [Knowledge Ingestion Job Wait](../../troubleshooting.md#knowledge-ingestion-job-wait)): the server creates a Kubernetes Job from its own image for each ingest (`src/core/knowledge-ingestion-job.ts`) and applies it through the `agentic-tools` plugin. The chart does not render that Job, so it cannot give it a context the way it does its own pods. It hands the server three JSON objects as environment variables, and the server puts each on the Job as it is; the server's code holds no default of its own:

| Environment variable of the server | Value it comes from | Goes on the Job's |
|------------------------------------|---------------------|-------------------|
| `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT` | `podSecurityContext` | pod `securityContext` |
| `KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT` | `securityContext` | `securityContext` of the container `knowledge-ingest` |
| `KNOWLEDGE_INGESTION_RESOURCES` | `knowledge.ingestionJob.resources` | `resources` of the container `knowledge-ingest` |

With the default values the server's container gets these three (each `value` is JSON inside a quoted YAML string):

```bash
helm template nlp-ms charts --show-only templates/deployment.yaml \
  | grep -A1 'KNOWLEDGE_INGESTION_\(POD_SECURITY_CONTEXT\|CONTAINER_SECURITY_CONTEXT\|RESOURCES\)'
```

```yaml
        - name: KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT
          value: "{\"runAsGroup\":10001,\"runAsNonRoot\":true,\"runAsUser\":10001,\"seccompProfile\":{\"type\":\"RuntimeDefault\"}}"
        - name: KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT
          value: "{\"allowPrivilegeEscalation\":false,\"capabilities\":{\"drop\":[\"ALL\"]},\"readOnlyRootFilesystem\":true}"
        - name: KNOWLEDGE_INGESTION_RESOURCES
          value: "{\"limits\":{\"cpu\":\"500m\",\"memory\":\"1Gi\"},\"requests\":{\"cpu\":\"50m\",\"memory\":\"128Mi\"}}"
```

The Job's pod the server builds from those three: the server pod's security context, resources of its own, and no volume of its own with the default values (the corporate-CA mount is added only when `corporateCa.configMapName` is set) and no ServiceAccount token: the pod sets `automountServiceAccountToken: false` whatever the variables say (GitHub issue #618). This is what the server's manifest builder, `buildKnowledgeIngestionJobManifest`, produces from the variables above, cut to the fields they set and `automountServiceAccountToken`; it was not read back from a cluster:

```yaml
    spec:
      automountServiceAccountToken: false
      securityContext:
        runAsGroup: 10001
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
      - name: knowledge-ingest
        securityContext:
          allowPrivilegeEscalation: false
          capabilities:
            drop:
            - ALL
          readOnlyRootFilesystem: true
        resources:
          limits:
            cpu: 500m
            memory: 1Gi
          requests:
            cpu: 50m
            memory: 128Mi
```

The Job needs no writable volume: the ingest worker writes nothing, so the read-only root filesystem needs no `emptyDir` (that is read from the worker's code, not shown by an ingest run on a cluster: an ingest that fails with `EROFS` is a bug to report). The manifest adds no volume by default; the one volume it can add is the corporate CA bundle, a read-only `ConfigMap` mount, when `corporateCa.configMapName` is set. The Job's pod runs as the chart's ServiceAccount (`serviceAccountName`, so the account's `imagePullSecrets` apply) but mounts no token for it: the manifest sets `automountServiceAccountToken: false` on the pod, and the pod's setting wins over the account's, so there is no projected `kube-api-access-*` volume and no `/var/run/secrets/kubernetes.io/serviceaccount` directory, with the chart's own ServiceAccount (the default, `serviceAccount.create=true`) or an account of your own (`serviceAccount.create=false`). The ingest worker talks to the `agentic-tools` plugin over HTTP and never calls the Kubernetes API, so it does not need the token, and the chart's own ServiceAccount is bound to a ClusterRole that can write any resource in the cluster (`charts/templates/clusterrole.yaml`). There is no value to turn the mount back on (GitHub issue #618).

**The size limit and the plugin image.** Job mode accepts at most 131,043 bytes of content per ingest and refuses a larger request with 400 `INVALID_CONTENT` (see [Job mode: a byte limit](../../knowledge-restful-api.md#job-mode-a-byte-limit)). The check on the Job's size in the cluster assumes that the `kubectl` that runs the apply, the one in the `agentic-tools` plugin image, is built with Go 1.22 or later (kubectl v1.30 or later). The images built from this repository pin kubectl v1.36.0. If you set `plugins.agentic-tools.image.repository` or `plugins.agentic-tools.image.tag` to another image, keep that requirement: with an older `kubectl`, a document with thousands of U+0008 or U+000C characters can pass the check and then fail the apply with a 500 that names no cause, and no other document is affected (what the caller sees is in the linked section).

To change what the Job runs as, change the values:

- **The contexts** are the top-level `podSecurityContext` and `securityContext`, the ones every `nlp-ms` image pod takes, so a field changed there changes the Job too and [Change a default](#change-a-default) applies unchanged. On OpenShift the same `runAsUser: null` and `runAsGroup: null` as for the other pods leave the Job's pod without fixed IDs (no extra key for the Job):

  ```bash
  helm template nlp-ms charts --set podSecurityContext.runAsUser=null --set podSecurityContext.runAsGroup=null \
    --show-only templates/deployment.yaml | grep -A1 KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT
  ```

  ```yaml
          - name: KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT
            value: "{\"runAsNonRoot\":true,\"seccompProfile\":{\"type\":\"RuntimeDefault\"}}"
  ```

- **The resources** are `knowledge.ingestionJob.resources`, and setting one field keeps the others. For a document whose ingest ends in a `Failed` Job because the container ran out of memory:

  ```bash
  helm template nlp-ms charts --set knowledge.ingestionJob.resources.limits.memory=2Gi \
    --show-only templates/deployment.yaml | grep -A1 KNOWLEDGE_INGESTION_RESOURCES
  ```

  ```yaml
          - name: KNOWLEDGE_INGESTION_RESOURCES
            value: "{\"limits\":{\"cpu\":\"500m\",\"memory\":\"2Gi\"},\"requests\":{\"cpu\":\"50m\",\"memory\":\"128Mi\"}}"
  ```

- **`null` leaves the Job without it.** A context or the resources set to `null` (or a context whose every key is `null`) renders no entry, and the server then builds the Job without that field. With `--set podSecurityContext=null` the pod entry is gone and the other two stay:

  ```bash
  helm template nlp-ms charts --set podSecurityContext=null --show-only templates/deployment.yaml \
    | grep -A1 'KNOWLEDGE_INGESTION_\(POD_SECURITY_CONTEXT\|CONTAINER_SECURITY_CONTEXT\|RESOURCES\)'
  ```

  ```yaml
          - name: KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT
            value: "{\"allowPrivilegeEscalation\":false,\"capabilities\":{\"drop\":[\"ALL\"]},\"readOnlyRootFilesystem\":true}"
          - name: KNOWLEDGE_INGESTION_RESOURCES
            value: "{\"limits\":{\"cpu\":\"500m\",\"memory\":\"1Gi\"},\"requests\":{\"cpu\":\"50m\",\"memory\":\"128Mi\"}}"
  ```

- **A value that is not a map** fails the render and names the key, so `helm install` and `helm upgrade` create nothing (the same for `knowledge.ingestionJob` itself and for the contexts, as above):

  ```text
  $ helm template nlp-ms charts --set knowledge.ingestionJob.resources=oops
  knowledge.ingestionJob.resources is "oops", but it must be a map (Kubernetes resource requests and limits). Set it to null to give the knowledge ingestion Job none.
  ```

  (Helm prints two `coalesce.go` warnings first, that it cannot overwrite a table with a non-table, and prefixes the message with `Error: execution error at (nlp-ms/templates/...): `.)

The server reads the three variables each time it creates a Job. A variable that is unset, blank or `{}` means none. Anything else that is not a JSON object (malformed JSON, or an array, a string, a number, a boolean or `null`) fails the ingest before any Job is created, and the error names the variable and never repeats its value. One can get there through `extraEnv`, which is appended last and so wins over the chart's entry. With `KNOWLEDGE_INGESTION_RESOURCES` set to `oops` the ingest fails with:

```text
KNOWLEDGE_INGESTION_RESOURCES must be a JSON object
```

When a variable's value is not a JSON object, the server never falls back to a Job without the context: a security context that quietly became none would put a pod that can escalate privileges where the operator asked for a restricted one. An unset, blank or `{}` variable is the one case that gives a Job without the field that variable carries, and only that one, because each variable is read on its own. With the chart's default values, blanking `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT` (for example through `extraEnv`) drops the pod-level fields (the non-root user and group, the seccomp profile), blanking `KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT` drops the container-level fields (no privilege escalation, all capabilities dropped, the read-only root filesystem), and blanking `KNOWLEDGE_INGESTION_RESOURCES` drops the requests and limits; the other two stay.

### Upgrading

- **A new chart with an older image works.** The chart mounts an `emptyDir` over every path the server writes, so the image's root-owned `/app/sessions` does not matter, and a pod that runs as UID `10001` in an image that has no such user starts.
- **The image outside the chart.** It now runs as UID `10001`. Run with a host directory mounted at `/app/sessions` (or `/app/tmp`, `/app/eval`), that directory must be writable by UID `10001`, or the server exits at startup with `FATAL: Session directory is not writable`.
- **`helm upgrade --reuse-values` of a release of this chart installed directly keeps the values of the release you upgrade from**, so none of the keys above exist: the pods render with no security context from them and no new resources, and the emptyDirs have no size limit. Redis keeps its old requests and limits, which the template renders itself when `cache.resources` is absent. The server still gets its `emptyDir` mounts, which do not depend on a key. Use `--reset-then-reuse-values`, or pass your values file again. A release of the umbrella chart `nlp-ms-stack`, which has this chart as a subchart (`npm run dev:deploy` upgrades it with `--reuse-values`), is different: Helm gives the subchart its new defaults for every key the reused values lack, so the new contexts, resources and size limits apply there (rendered with the old `nlp-ms` values under `nlp-ms:`; not run as an upgrade).
- **The ingest Job follows the values the server was rendered with.** It gets its context and resources from the server's environment (see [The knowledge ingestion Job](#the-knowledge-ingestion-job)). A release upgraded with `--reuse-values` keeps the old release's values and does not get the new chart's defaults for a key the old chart lacked, so what its Jobs get depends on the chart it came from (the first two cases rendered with those keys set to `null`, not run as an upgrade): (1) from a release before the contexts of #425, which has no `podSecurityContext` or `securityContext`, the server gets none of the three variables and its Jobs stay as they were; (2) from a release of #425 up to this change, the server gets the two context variables from the reused values and no resources variable, because that release has no `knowledge.ingestionJob`, so its Jobs now get the two contexts its other pods have and still no requests or limits; (3) with `--reset-then-reuse-values`, or with your values file passed again, the new defaults apply, the Job's resources included. The server reads the variables, so the image must be from this change as well: an older image ignores them. The umbrella chart `nlp-ms-stack` case above applies here too.
- **Qdrant on storage that does not apply `fsGroup`** (see "Qdrant and its volumes") cannot start on a fresh volume, and an existing volume keeps working: the chart no longer runs the root init container that chowned it. Set `qdrant.updateVolumeFsOwnership=true` there if the storage lets root change ownership, and otherwise have the volume provided owned by `1000:3000` (see "Qdrant and its volumes"). A volume an earlier release already chowned stays owned by `1000:3000`, so an upgrade keeps working on any storage.
- **A plugin image that cannot run with every capability dropped** (it starts as root and drops privileges, or needs a capability) fails to start after the upgrade: add what it needs to that plugin's `securityContext`, as above.
- **A Cluster Autoscaler** with its default `--skip-nodes-with-local-storage=true` keeps a node that runs a pod with an `emptyDir`. Before this change the server pod had none. The chart annotates the server pod with `cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes` naming its four volumes, so the node can go. The KB-sync Job pods are not annotated: an eviction of a running hook Job would fail the release.

### Not covered

The pods of the Qdrant subchart are not rendered from these values, nor by the chart's own templates: they are the subchart's. Its `helm test` Pod, `<release>-qdrant-test-db-interaction`, which only `helm test` creates, has no `securityContext` and runs as root (the subchart exposes only its image and resources); its StatefulSet's two `emptyDir`s, `qdrant-snapshots` (while `qdrant.snapshotPersistence.enabled` is false, the default) and `qdrant-init`, have no size limit; and its `qdrant` container has no `ephemeral-storage` request or limit. These three are GitHub issue #612.

The knowledge ingestion Job mounts no ServiceAccount token (`automountServiceAccountToken: false` on its pod, GitHub issue #618), so code that runs in it cannot use the Kubernetes API as the chart's ServiceAccount, which with the default `serviceAccount.create=true` is bound to a ClusterRole that can write any resource in the cluster. That alone does not contain a compromised worker: the Job still reaches the `agentic-tools` plugin, whose `POST /execute` runs any tool, `kubectl_apply` included, for any caller that can reach its Service, with no authentication and no NetworkPolicy, and the plugin's pod runs as that same ServiceAccount (GitHub issue #619).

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
