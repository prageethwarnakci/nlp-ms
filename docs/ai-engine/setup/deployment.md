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
- **Security** — least-privilege RBAC for the plugin's ServiceAccount, see [Kubernetes RBAC](#kubernetes-rbac)

## Prerequisites

- Kubernetes cluster 1.30+ with kubectl access. An older one (1.19+) needs `serviceAccount.jobAdmissionPolicy.enabled=false`, which leaves out a restriction: see [Job creation and the admission policy](#job-creation-and-the-admission-policy)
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

# The two credentials of the agentic-tools plugin: two different values (see "Plugin authentication")
export PLUGIN_SERVER_TOKEN=$(openssl rand -hex 32)
export PLUGIN_WORKER_TOKEN=$(openssl rand -hex 32)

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
  -f <(printf 'secrets:\n  aiProviderKey: "%s"\n  openai:\n    apiKey: "%s"\n  auth:\n    token: "%s"\n  pluginServerToken:\n    token: "%s"\n  pluginWorkerToken:\n    token: "%s"\n' \
    "$AI_PROVIDER_KEY" "$OPENAI_API_KEY" "$NLP_MS_AUTH_TOKEN" "$PLUGIN_SERVER_TOKEN" "$PLUGIN_WORKER_TOKEN") \
  --set ingress.enabled=true \
  --set ingress.className="$INGRESS_CLASS_NAME" \
  --set ingress.host="nlp-ms.127.0.0.1.nip.io" \
  --namespace nlp-ms \
  --wait
```

**Notes**:
- Replace `nlp-ms.127.0.0.1.nip.io` with your desired hostname for external access.
- **Secrets stay off the command line.** While `helm` runs, every argument is readable by other users on the same host or CI runner (`ps`, `/proc/<pid>/cmdline`), so a secret passed as `--set secrets.auth.token="$NLP_MS_AUTH_TOKEN"` is exposed. The command above hands the secret values to Helm through a values file instead: `-f <(printf ...)` is a process substitution, which gives Helm a file descriptor (`/dev/fd/63` in bash, `/dev/fd/11` in zsh) that holds the YAML. `printf` is a shell builtin, so no process has the values as arguments. Run it in bash or zsh: a POSIX `sh` such as dash stops with `Syntax error: "(" unexpected`. The values go into the YAML between double quotes, so one that holds a `"`, a `\` or a line break breaks or changes it (a `"` fails with `Error: failed to parse /dev/fd/63`, a `\` is read as an escape and changes the value, and a line break is silently folded into a space); the keys and tokens in this guide, and `openssl rand -base64 32`, do not hold those. For a value that might, build the file with `jq`, which quotes all of them, and export the variable so that `jq` reads it from its environment: `-f <(jq -n '{secrets: {auth: {token: env.NLP_MS_AUTH_TOKEN}}}')`. Helm still stores the values you pass in the release record (a Secret in the release's namespace; `helm get values` shows them), whichever way they reach it.
- For enhanced security, create a secret named `nlp-ms-secrets` yourself with keys `anthropic-api-key` (or `ai-provider-key` for a non-Anthropic provider), `openai-api-key`, `auth-token`, `plugin-server-token` and `plugin-worker-token`, and leave the `-f <(printf ...)` line out of the Helm command above (the chart then renders no Secret and reads yours): the value never passes through Helm. The two plugin keys are required: the `agentic-tools` plugin pod does not start until both exist (see [Plugin authentication](#plugin-authentication)). Create the Secret before the install, from a file descriptor rather than with `--from-literal`, which puts the value in `kubectl`'s arguments:

  ```bash
  kubectl create namespace nlp-ms
  kubectl --namespace nlp-ms create secret generic nlp-ms-secrets \
    --from-env-file=<(printf '%s=%s\n' \
      ai-provider-key "$AI_PROVIDER_KEY" openai-api-key "$OPENAI_API_KEY" auth-token "$NLP_MS_AUTH_TOKEN" \
      plugin-server-token "$PLUGIN_SERVER_TOKEN" plugin-worker-token "$PLUGIN_WORKER_TOKEN")
  ```

  Adding `--dry-run=client -o json` to that command and reading `.data | keys` with `jq` lists `ai-provider-key`, `auth-token`, `openai-api-key`, `plugin-server-token` and `plugin-worker-token` and creates nothing, so you can check the key names before the install.

  An empty value is allowed (`key=` gives an empty entry), and a value with `=`, quotes, `#`, `$` or `\` in it is stored as it is; a line break or carriage return is not (`kubectl` reads the file line by line, so the text after a newline is dropped when it is blank or starts with `#`, and otherwise becomes another entry, possibly with a value copied from `kubectl`'s own environment; a carriage return is stripped), and a value that is not valid UTF-8, or a line of 64 KiB or more, fails or empties the Secret. Tokens and API keys are single lines. For a value that is not, use `--from-file=<key>=/dev/stdin` as below, which stores the bytes as they are. For one key from a variable, `printf %s "$NLP_MS_AUTH_TOKEN" | kubectl --namespace nlp-ms create secret generic nlp-ms-secrets --from-file=auth-token=/dev/stdin` works too.
- To replace or remove a credential later, see [Removing or Changing a Credential](#removing-or-changing-a-credential).
- For all available configuration options, see the [Helm values file](https://github.com/prageethwarnak/nlp-ms/blob/main/charts/values.yaml).
- **Global annotations**: Add annotations to all Kubernetes resources using `annotations` in your values file (e.g., for [Reloader](https://github.com/stakater/Reloader) integration: `reloader.stakater.com/auto: "true"`).
- **Custom endpoints** (OpenRouter, self-hosted): See [Custom Endpoint Configuration](#custom-endpoint-configuration) for environment variables, then use `--set` or values file with `ai.customEndpoint.enabled=true` and `ai.customEndpoint.baseURL`.
- **Observability/Tracing**: Add tracing environment variables via `extraEnv` in your values file. See [Observability Guide](../operations/observability.md) for complete configuration.
- **Git-backed knowledge sources**: to sync a Git repository's Markdown content into the knowledge base on a schedule, configure `knowledgeSync.enabled=true` and `knowledgeSync.sources[]` in your values file — an in-repo CronJob worker handles this natively (no separate controller install needed). See `knowledgeSync` in the [Helm values file](https://github.com/prageethwarnak/nlp-ms/blob/main/charts/values.yaml) for the full source schema.

### Step 3: Connect a Client

With the server running, connect using your preferred access method:

- **[MCP Client Setup](/docs/mcp)** — Connect via MCP protocol from Claude Code, Cursor, or other MCP clients
- **REST API** — Call the HTTP endpoints directly for terminal and CI/CD use — no separate CLI is shipped in this repo

## Removing or Changing a Credential

When you supply a `secrets.*` value, the chart renders the Secret (`nlp-ms-secrets`, or `secrets.name`) and writes these keys into it:

| Helm value | Key in the Secret |
|------------|-------------------|
| `secrets.auth.token` | `auth-token` |
| `secrets.anthropic.apiKey` | `anthropic-api-key` |
| `secrets.openai.apiKey` | `openai-api-key` |
| `secrets.aiProviderKey` | `ai-provider-key` |
| `secrets.customEmbeddings.apiKey` | `custom-embeddings-api-key` |
| `secrets.dispatchToken.token` | `dispatch-token-secret` |
| `secrets.icMsBearerToken.token` | `ic-ms-bearer-token` |
| `secrets.idMsBearerToken.token` | `id-ms-bearer-token` |
| `secrets.pluginServerToken.token` | `plugin-server-token` |
| `secrets.pluginWorkerToken.token` | `plugin-worker-token` |

The key names are the defaults; each has a `keyName` value (`secrets.aiProviderKeyName` for the AI provider key).

`helm upgrade` removes the key of a credential that the release's values no longer hold, and `helm rollback` removes a key the earlier revision does not have. Which values the release holds after an upgrade depends on what you pass:

| The upgrade | A credential you do not pass |
|-------------|------------------------------|
| Uses `--reset-values` | Is removed, even when you pass no value |
| Uses `--reuse-values` or `--reset-then-reuse-values` | Is kept |
| Uses none of those flags and passes at least one value (`--set`, or a `-f` file that holds one) | Is removed |
| Uses none of those flags and passes no value (no `--set` or `-f`, or only empty values files) | Is kept: Helm reuses the release's values |

So pass every credential on every upgrade that passes values. To remove one while keeping the rest of the release's values, set it to empty: `--reset-then-reuse-values --set secrets.dispatchToken.token=`. Three things to know:

- **With no credential left, the whole Secret goes.** The chart then renders no Secret and Helm deletes it, keys you added by hand included. Earlier chart versions did the same.
- **The upgrade restarts the server.** A running pod keeps the values it started with, and a changed Secret restarts nothing by itself, so with a chart-owned Secret the server pods carry the annotation `checksum/secrets`. It changes when a value in the Secret changes or is removed, and `helm upgrade` then replaces the pods; with unchanged values it stays and they are left alone. The plugin tokens have an annotation of their own, which restarts the plugin and server pods (see [Plugin authentication](#plugin-authentication)). The CronJobs and new ingest Jobs read the values when their pods start. The first upgrade to a chart version that has the annotation restarts the server once.
- **The two plugin tokens go together.** While plugin authentication is on (the default), a chart-owned Secret needs both: an upgrade that passes other values without them is refused and changes nothing.
- **Removing `secrets.auth.token` turns authentication off.** After the upgrade the server accepts requests without a token. To replace a token, set the new value: the old one is refused once the new pods have replaced the old ones.

If you create the Secret yourself and supply no `secrets.*` value, the chart renders none, changes nothing in yours and cannot tell that you changed it: after a change, run `kubectl --namespace nlp-ms rollout restart deployment/nlp-ms`. The same goes for a value you change in the chart's Secret with `kubectl`.

Anyone who can get pods can read the `checksum/secrets` annotation. It is a slow hash (scrypt) of all the values in the Secret but the two plugin tokens, salted with the namespace and the Secret's name, so it can only be attacked by guessing every value in it at once. Where the only value is short or easy to guess, such as a hand-picked auth token, it gives such a reader something to test guesses against. Use long random values, such as the output of `openssl rand -hex 32`.

Observed on a one-node Kind cluster (Kubernetes 1.36.1, Helm 3.20.2), with `GET /api/v1/tools` through a port-forward: after `helm upgrade --wait` with a changed `secrets.auth.token` there was a new server pod, the old token got 401 and the new one 200; an upgrade with unchanged values kept the pod; an upgrade without the token replaced it, and a request with no token got 200.

### Keys left behind by an earlier chart version

Chart versions before this one wrote the Secret with `stringData`, and Helm never removed a key from it. The upgrade to this version does not remove those keys either, nor a credential you drop in that same upgrade, as long as it still supplies at least one credential (with none, Helm deletes the whole Secret, as above). List the keys (this prints names, not values):

```bash
kubectl --namespace nlp-ms get secret nlp-ms-secrets -o go-template='{{range $key, $value := .data}}{{$key}}{{"\n"}}{{end}}'
```

```text
ai-provider-key
auth-token
dispatch-token-secret
plugin-server-token
plugin-worker-token
```

Here the values supply `aiProviderKey`, `auth.token` and the two plugin tokens, so `dispatch-token-secret` was left behind. Remove it, then restart the server:

```bash
kubectl --namespace nlp-ms patch secret nlp-ms-secrets --type=json -p '[{"op":"remove","path":"/data/dispatch-token-secret"}]'
kubectl --namespace nlp-ms rollout restart deployment/nlp-ms
```

```text
secret/nlp-ms-secrets patched
deployment.apps/nlp-ms restarted
```

`helm rollback` to a revision made by an earlier chart version writes the keys that revision's values held. With Helm 3 it also drops every other key of the chart's Secret, ones you added by hand included.

### Hand edits under Helm 4

A release installed with Helm 4 uses server-side apply. If you edit a key of the chart's Secret with `kubectl`, the next upgrade that would set another value stops:

```text
Error: UPGRADE FAILED: conflict occurred while applying object nlp-ms/nlp-ms-secrets /v1, Kind=Secret: Apply failed with 1 conflict: conflict with "kubectl-patch" using v1: .data.auth-token
```

Put the value you want in the Helm values and run the upgrade with `--force-conflicts`, which overwrites the hand edit.

## Credentials in Pod Environment Variables

A pod spec shows every literal `value` of an environment variable to anyone who can `get` or `list` pods in the namespace, the `agentic-tools` plugin's ServiceAccount among them (see [Kubernetes RBAC](#kubernetes-rbac)). So the pods read these from a Secret, never from a literal value (GitHub issues #717 and #725):

| Variable, and the pod that gets it | Give it in the values | Or name a Secret of yours (default key) |
|------------------------------------|-----------------------|-----------------------------------------|
| Server: `REDIS_URL` of an external Redis (`cache.enabled=false`) | `cache.external.url` | `cache.external.existingSecret.name` (`redis-url`) |
| Server: `CUSTOM_LLM_HEADERS` (`ai.customEndpoint.enabled=true`) | `ai.customEndpoint.headers` | `ai.customEndpoint.headersExistingSecret.name` (`custom-llm-headers`) |
| `agentic-tools` plugin: `QDRANT_API_KEY` of an external Qdrant (`qdrant.enabled=false`) | `qdrant.external.apiKey` | `qdrant.external.existingSecret.name` (`qdrant-api-key`) |

The credentials of the `secrets.*` values and the Postgres password were already read from Secrets.

### A value given in the values

The chart puts it into a Secret it renders for the release, `<fullname>-env-credentials`, and the pod refers to that. With this `values.yaml` (made-up values):

```yaml
cache:
  enabled: false
  external:
    url: "rediss://app:example-password@redis.example.com:6379"
ai:
  customEndpoint:
    enabled: true
    baseURL: "https://llm.example.com/v1"
    headers: '{"x-api-key": "example-key"}'
```

```bash
helm template nlp-ms charts --namespace nlp-ms -f values.yaml \
  --show-only templates/env-credentials-secret.yaml --show-only templates/deployment.yaml
```

the render holds these, among the rest:

```yaml
kind: Secret
metadata:
  name: "nlp-ms-env-credentials"
type: Opaque
data:
  "custom-llm-headers": "eyJ4LWFwaS1rZXkiOiAiZXhhbXBsZS1rZXkifQ=="
  "redis-url": "cmVkaXNzOi8vYXBwOmV4YW1wbGUtcGFzc3dvcmRAcmVkaXMuZXhhbXBsZS5jb206NjM3OQ=="
```

```yaml
        - name: REDIS_URL
          valueFrom:
            secretKeyRef:
              name: "nlp-ms-env-credentials"
              key: "redis-url"
```

A Secret that changes restarts nothing by itself, so the server pods also carry the annotation `checksum/env-credentials`: change a value and run `helm upgrade`, and they roll. Take a value out of the values and `helm upgrade` removes its key, and the Secret with its last key.

**An external Qdrant.** Only the plugin talks to Qdrant, so only its pod gets the key, with an annotation of its own: a changed key rolls the plugin and leaves the server running. With this `values.yaml`:

```yaml
qdrant:
  enabled: false
  external:
    url: "https://qdrant.example.com:6333"
    apiKey: "example-qdrant-key"
```

`helm template nlp-ms charts --namespace nlp-ms -f values.yaml` puts `"qdrant-api-key"` into the same Secret, and the plugin's container has:

```yaml
        - name: QDRANT_API_KEY
          valueFrom:
            secretKeyRef:
              name: "nlp-ms-env-credentials"
              key: "qdrant-api-key"
```

Use an `https` URL: over `http` the key crosses the network in plaintext. The key is used only with `qdrant.enabled=false`. Until GitHub issue #725 the chart ignored `qdrant.external.apiKey`, so a release that already sets it starts sending it on its next upgrade. A `QDRANT_API_KEY` of your own under `plugins.agentic-tools.env` still wins (the chart then adds none). One given through `plugins.agentic-tools.envFrom` does not, because Kubernetes puts `env` over `envFrom`: empty `qdrant.external.apiKey` if you use that.

A cluster check on 2026-12-16 (Kind, Qdrant v1.15.5 with `QDRANT__SERVICE__API_KEY` set as the external server): with the chart from before this change the plugin's `collection_initialize` answered `Unauthorized` although the values held the key, and with this chart it initialized the collection, from `apiKey` and from `existingSecret`.

### A Secret of your own

This also keeps the value out of your values files and out of the release that Helm stores.

```bash
kubectl --namespace nlp-ms create secret generic my-redis --from-file=redis-url=./redis-url.txt
```

```yaml
cache:
  enabled: false
  external:
    existingSecret:
      name: my-redis
```

The pod does not start while the Secret or its key is missing. Changing the Secret restarts nothing: run `kubectl --namespace nlp-ms rollout restart deployment/nlp-ms` (for the Qdrant key, `deployment/<release>-agentic-tools`). Setting both the value and the Secret fails the render:

```text
cache.external.url and cache.external.existingSecret.name are both set, but the pod takes REDIS_URL from one of them. Remove one (on an upgrade with --reuse-values, set it to the empty string).
```

(Helm prefixes it with `Error: execution error at (nlp-ms/templates/...): `.)

Give your Secret a name other than `<fullname>-env-credentials`, which is the chart's: the render fails for that one too.

### Your own environment variables

`extraEnv` and `plugins.<name>.env` are written into the pod specs as you give them. Give a credential with `valueFrom`:

```yaml
extraEnv:
  - name: NLP_MS_GIT_TOKEN
    valueFrom:
      secretKeyRef:
        name: my-secrets
        key: git-token
```

These are literal values too, so do not put a user name, password or token in one: the URL values (`ai.baseURL`, `ai.embeddings.baseURL`, `ai.customEndpoint.baseURL` and `embeddingsBaseURL`, `intent.dispatch.icMsBaseUrl` and `idMsBaseUrl`, `webUI.baseUrl`, `qdrant.external.url` and `knowledgeSync.sources[].repository.url`, which takes its token from `repository.secretRef`).
The knowledge ingestion Job is built by the server, not by the chart. For `AI_PROVIDER_KEY`, and for `GENERATIVE_AI_PROVIDER_KEY` if you set it, the chart tells the server which Secret and key it reads the variable from itself (the `secrets.name` Secret, whether the chart renders it or you created it, or the `valueFrom.secretKeyRef` you give in `extraEnv`), and the Job refers to the same place, never to the value (GitHub issue #711). A key you give as a literal `value` in `extraEnv` is copied into the Job too. A `value` with a `$(NAME)` expansion is not, since it can hold a Secret's value: the Job then refers to the Secret named before it, or to the chart's own key. The names reach the server through a ConfigMap of the release, `<fullname>-ingest-key-refs`, which holds no key.

#### Replacing a variable the chart sets

An `extraEnv` entry with the name of a server variable the chart sets (`KNOWLEDGE_SIMILARITY_THRESHOLD`, `NLP_MS_AUTH_TOKEN` and so on) replaces the chart's. The pod lists each name once.

A reference with `optional: true` whose Secret, ConfigMap or key is missing leaves the server the chart's value. The chart keeps that value in one of two places:

| The chart's value is | Where it is kept |
|---|---|
| a literal (the chart's, or an earlier `extraEnv` entry's) | the Secret `<fullname>-env-defaults`, which the pod loads with `envFrom`. A Secret and not a ConfigMap, because an `extraEnv` literal can be a credential |
| a reference to a Secret | the variable `NLP_MS_FALLBACK_<NAME>`. The container starts through `/bin/sh`, which copies it to `<NAME>` when the override gave no value. An image of your own needs a `/bin/sh` for this |

So `kubectl describe` shows your entry under `<NAME>`, not the chart's value. The same holds between two entries of one name in `extraEnv`: the last one wins, and an `optional` one falls back to the one before it.

`$(NAME)` in an entry that extends the value it replaces keeps working: `value: "$(NLP_MS_AUTH_TOKEN)-suffix"` over the chart's Secret-backed token is the token and the suffix, as it was when the chart listed the name twice.

The chart refuses to render, and says which entry, when it cannot keep that behaviour:

- more than one `optional` entry over an earlier value of one name, because one variable has one fallback;
- an `extraEnv` name that starts with `NLP_MS_FALLBACK_` while the chart keeps such a fallback, because the chart uses those names;
- another entry's `$(NAME)` of a value that is kept as a fallback (a Secret-backed one), because Kubernetes expands `$(NAME)` before the start script has copied the fallback back. Give that entry the value without `$(NAME)`, or take the override out;
- an entry that expands `$(NAME)` of a name `extraEnv` lists more than once, when the value it would see changes. The chart keeps one value under the name (in the Secret above), and Kubernetes shows it to every entry, so an entry listed *before* that value's own entry would see it where it saw nothing or another value. List the entry after the last entry for `<NAME>`, or leave `$(NAME)` out. Only the last entry for each name counts: an earlier one that a later entry of the same name overwrites is dropped, and what it expands affects nothing;
- an `optional` reference over a value that itself expands `$(NAME)`, because the chart keeps that value under another place in the list, where `$(NAME)` can mean something else. Give the value without it, or set `optional: false`;
- a value of the chart's own that expands a name `extraEnv` replaces (an `ai.model` of `$(NAME)`, say), when it would see another value than before: it saw the chart's `<NAME>` only if the chart lists that variable first. An entry that `extraEnv` itself replaces is gone and needs nothing.

The Secret `<fullname>-env-defaults` holds only a literal: the chart's own, or an earlier `extraEnv` literal. Kubernetes shows a literal in the pod spec to whoever can read pods, so give a credential as a `secretKeyRef`, which the chart keeps as a reference and never copies.

### Upgrading from an earlier chart version

**The server container is now named `server`; it was `mcp-server`.** Change anything that names it: `kubectl logs -c` and `kubectl exec -c`, log and metric queries on the container label, admission policy rules, and annotations keyed by container name. The first upgrade replaces the whole container, so a change made to it by hand (`kubectl set env`, `kubectl set resources`) is lost.

The rename is what lets `helm upgrade` work on a release whose `extraEnv` replaced a chart variable. The earlier chart listed such a name twice, and Helm merges containers and variables by name: with the old container name, the upgrade would fail or silently delete the variable (GitHub issue #733). No `--force` and no deleting the Deployment is needed. **Check your `extraEnv` before upgrading:** where an entry was added by `helm upgrade` rather than at install, the running server may never have received it, and it takes effect now.

The earlier chart wrote `cache.external.url` and `ai.customEndpoint.headers` into the pod spec. Nothing in your values has to change, but:

- **Rotate a credential either of them held.** Anyone who could read pods could read it, and it stays in the old ReplicaSets and in Helm's release history until they are pruned.
- **The value is now used exactly as written.** Kubernetes expands `$(VAR)` and turns `$$` into `$` in a literal env value, and does neither to a value read from a Secret. If you doubled a `$` for that, write it once.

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
  -f <(printf 'secrets:\n  anthropic:\n    apiKey: "%s"\n  pluginServerToken:\n    token: "%s"\n  pluginWorkerToken:\n    token: "%s"\n' \
    "$ANTHROPIC_API_KEY" "$PLUGIN_SERVER_TOKEN" "$PLUGIN_WORKER_TOKEN") \
  # ... other settings
```

A `secrets.*` value such as `secrets.anthropic.apiKey` makes the chart create the whole Secret, and then the render fails unless both plugin token values come with it, which is why the command above has them (see [Plugin authentication](#plugin-authentication)). The same goes for every example below that sets a `secrets.*` value.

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
    "required": true,
    "tokenEnvVar": "PLUGIN_AUTH_AGENTIC_TOOLS"
  }
]'
export PLUGIN_AUTH_AGENTIC_TOOLS="<the plugin's server token>"
```

For Helm deployments, define plugins in `values.yaml` under `plugins:`. The chart will deploy the plugin service when `image` and `port` are set, or register an external plugin when `endpoint` is set.

### Plugin timeout: `timeout`

An entry of the plugin config can carry `timeout`, the time in milliseconds the client waits for one request to the plugin, `describe` and `invoke` alike. Without it the default is 300000 (five minutes). The chart's own `plugins.json` carries no `timeout`, so a Helm install always runs at the default; only a hand-written `NLP_MS_PLUGINS_CONFIG` or `/etc/nlp-ms/plugins.json` sets it.

- **`fetch` has two waits of 300000 ms, whatever `timeout` says.** The client calls Node's global `fetch` with its default dispatcher, which ends a request that has had no response headers for 300 s (`UND_ERR_HEADERS_TIMEOUT`), and a response whose body has gone 300 s without a chunk (`UND_ERR_BODY_TIMEOUT`). Neither is a cap on the whole request. A `timeout` below 300000 works as set: the client's own timer ends the request first. A `timeout` above 300000 is accepted and arms the same timer, but it cannot extend either wait: a plugin that needs longer than 300 s to send its headers, or that sends nothing for 300 s while it answers, fails at 300 s. A response that keeps sending data is ended only by the client's own timer, so there `timeout` is the deadline of the whole request.
- **A larger value is reported at startup, once per plugin.** The server, and any worker or script that loads the same JSON, writes one warning line that names the plugin, the configured value and the limit. From a config with `"timeout": 600000` for `slow-plugin` and no `timeout` for `default-plugin`:

  ```text
  [2026-12-17T08:24:26.900Z] WARN [plugin-manager] Plugin timeout is above the 300000 ms limit of fetch and cannot extend it: a request still ends after 300000 ms without response headers (UND_ERR_HEADERS_TIMEOUT) or between body chunks (UND_ERR_BODY_TIMEOUT) {"plugin":"slow-plugin","timeoutMs":600000,"limitMs":300000}
  ```

  `default-plugin` logs nothing, and neither does a `timeout` of 300000 or less. The line holds no URL and no token variable.
- **Nothing is clamped or rejected.** The config loads as it always did and the value stays in it; only the warning is new. Raising the limit would need a dispatcher with longer limits from `undici`, which the root package does not depend on (GitHub issue #702, owner decision of 2026-12-17: state the limit instead).

### Plugin credential: `tokenEnvVar`

The built-in `agentic-tools` plugin refuses a `POST /execute` that has no bearer token (see [Plugin authentication](#plugin-authentication)), so an entry of the plugin config can carry `tokenEnvVar`: the **name** of an environment variable that holds the token, never the token itself, because this JSON ends up in a ConfigMap and in Job manifests. When it is set, every request to that plugin, `describe` and `invoke` alike, carries `Authorization: Bearer <the variable's value>`; the value is read when the request is made and goes in that header only, never in the URL. Without `tokenEnvVar` the client sends no `Authorization` header, and a plugin that enforces authentication answers it with 401.

- **The name is yours to choose** in your own config. The chart uses `PLUGIN_AUTH_AGENTIC_TOOLS` for the built-in plugin on the server and on the knowledge sync, reconcile and ingest workloads, with the server token on the server and the worker token on the workers.
- **A bad variable stops the request before anything is sent.** If the variable is unset, empty, shorter than 32 characters after surrounding whitespace is trimmed, or holds a character that is not visible ASCII, the request fails with an error that names the variable and never repeats its value.
- **A request with `tokenEnvVar` does not follow a redirect, so `url` must be a base whose `/execute` does not redirect.** The plugin never redirects, and `fetch` would send the `Authorization` header on to a redirect target of the same origin, so a request that carries the token fails on a redirect (301, 302, 303, 307 or 308) instead of following it. The client calls `<url>/execute`: `url` is the base to which `/execute` is appended, not the address of the endpoint itself. If the plugin sits behind a proxy or ingress that redirects, there are two cases. A redirect that moves the **base** (http to https, another host or port, a path prefix) is fixed by giving the new base in `url`, so that `<url>/execute` is exactly the address that answers the `POST` without a redirect. A redirect whose target does **not** end in `/execute` (a trailing slash on `/execute`, a different path) cannot be followed by this client for any plain base URL: a `url` that ends in that target only makes the client call the target followed by `/execute`, so the proxy or ingress has to answer `POST /execute` itself, without a redirect, or be reconfigured. In the chart the `url` of an external plugin is its `endpoint`, which the chart passes on as `url`, and the entry that carries `tokenEnvVar` is `agentic-tools`. The call fails with `Failed to communicate with plugin (TypeError: UNKNOWN)`, and the client writes one warn line, `Plugin request failed at the transport level`, with `"errorName":"TypeError"` and `"causeCode":"UNKNOWN"`, and nothing from the redirect: not its target and not the `Location` value. A discovery that meets a redirect is retried like any other transport failure (two attempts, then the background retry for a plugin that is not `required`; a required plugin fails discovery). A plugin entry **without** `tokenEnvVar` sends no credential and follows redirects as before. [The troubleshooting entry](../../troubleshooting.md#the-agentic-tools-plugin-refuses-calls-or-does-not-start-github-issue-619) shows how to tell this from another transport failure.
- **A bad `tokenEnvVar` stops the config from loading.** A `tokenEnvVar` that is not a non-empty string is refused instead of being dropped (a dropped one would mean "no authentication"). The real error, from `PluginManager.parsePluginConfig()` with `"tokenEnvVar": 5`:

  ```text
  Plugin at index 0 (agentic-tools) has an invalid 'tokenEnvVar' field: it must be a non-empty string naming an environment variable
  ```

**The evaluation script.** `npm run eval:tool-loop-iterations` builds its plugin client from `NLP_MS_PLUGINS_CONFIG` the same way, reaches the plugin through a port-forward of its Service, and calls `vector_search`, which the worker token may not call, so it needs the **server** token. Put `tokenEnvVar` in the JSON as in the example above and export the server token (the `plugin-server-token` key of your Secret) under that name. With `NLP_MS_PLUGINS_CONFIG` unset the script says so and exits with status 2:

```text
No plugins configured — set NLP_MS_PLUGINS_CONFIG (e.g. '[{"name":"agentic-tools","url":"http://localhost:8080","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}]' with the agentic-tools service port-forwarded). The plugin wants a bearer token on POST /execute: keep "tokenEnvVar" in the JSON and export the server token under that name (export PLUGIN_AUTH_AGENTIC_TOOLS=<the server token of the plugin>); with authentication off on the plugin, leave "tokenEnvVar" out.
```

A refused `describe` there is only a warning and a run that measures nothing, because that entry has no `required`; the warning names the status (see [Plugin refusals](../../troubleshooting.md#the-agentic-tools-plugin-refuses-calls-or-does-not-start-github-issue-619)). `kubectl port-forward` to the plugin worked on a cluster where Calico enforced its NetworkPolicy (GitHub issue #694), as expected: the connection is made inside the pod's network namespace. Other network plugins were not run, so check it on yours.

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
        - name: AGENTIC_TOOLS_MAX_BODY_BYTES
          value: "65011712"
        - name: AGENTIC_TOOLS_SERVER_TOKEN
          valueFrom:
            secretKeyRef:
              name: "nlp-ms-secrets"
              key: "plugin-server-token"
        - name: AGENTIC_TOOLS_WORKER_TOKEN
          valueFrom:
            secretKeyRef:
              name: "nlp-ms-secrets"
              key: "plugin-worker-token"
```

The two token entries are the plugin's credentials (see [Plugin authentication](#plugin-authentication)); they are there with the default values, and absent only when you set `plugins.agentic-tools.auth.enabled=false`.

Two details:

- **`env` wins over `envFrom`.** The chart cannot read a ConfigMap or Secret at render time, so a `PORT` inside an `envFrom` source does not stop the chart setting its own. Kubernetes gives `env` precedence over `envFrom`, so the chart's `PORT` wins, which keeps the process on the port the probes and the Service use. To use another port, change `plugins.<name>.port`, or set `PORT` in `env`.
- **`plugins.agentic-tools.env` renders.** Before the fix for GitHub issue #486, setting `plugins.agentic-tools.env` made `helm template` fail with a YAML parse error (the entries sat at a different indent from the chart's own `QDRANT_URL`). They now share one indent.

**Older chart versions.** Before GitHub issue #505 the chart did not set `PORT`: `plugins.<name>.port` only told the chart where to look, and the process listened on its own default (`8080` for `agentic-tools`), so any other port sent the probes and the Service to a port nothing listened on (the readiness probe failed, the Service had no ready endpoint, and the failing liveness probe restarted the container). On such a version, also give the container the same `PORT` through `envFrom` (a ConfigMap holding `PORT: "9090"`, created in the release namespace first, or the pod stays in `CreateContainerConfigError`), or keep the port at `8080`. On those versions do not use `plugins.agentic-tools.env` (issue #486).

### Plugin authentication

Before GitHub issue #619 the `agentic-tools` plugin served `POST /execute` to any pod that could reach its Service. That endpoint runs 17 tools, `kubectl_apply` among them, as the chart's ServiceAccount, which was then bound to a ClusterRole that could write any resource in the cluster (GitHub issue #642 has narrowed it since: see [Kubernetes RBAC](#kubernetes-rbac)). The plugin now needs `Authorization: Bearer <token>` on every `POST /execute`. **This is a breaking change**: an upgraded release's plugin does not start until it has its two tokens, so read [Install and upgrade, in this order](#install-and-upgrade-in-this-order) before upgrading. `SECURITY.md` at the root of the repository, section "The agentic-tools plugin trust model", describes the trust model and what it does not cover. The tokens travel over plain HTTP inside the cluster: see [The token travels as plaintext HTTP](#the-token-travels-as-plaintext-http).

**Two credentials.**

| Credential | Secret key | Used by | Tools it may call |
|---|---|---|---|
| Server token | `plugin-server-token` | the server, and anything you run in its place (the evaluation script) | all 17 |
| Worker token | `plugin-worker-token` | the knowledge ingestion Job pods, the KB sync CronJob and its hook Job, and the KB reconcile CronJob | seven: `vector_query`, `vector_delete`, `vector_update_payload`, `vector_store`, `vector_list`, `knowledge_chunk`, `collection_initialize`, on the `knowledge-base` collection only |

The server needs the `kubectl_*` tools to run the ingest Job, so no single credential could both serve it and be refused them; the ingest worker, which processes untrusted documents, gets the second one, which has none. The worker list is fixed in the plugin's code, not read from your values or from a request, and anything not on it is refused: a tool added to the plugin later stays refused to the worker token until someone adds it to that list. The collection is fixed the same way (GitHub issue #644): a worker tool that takes a `collection` runs only when it names `knowledge-base`, for reads as for writes, so the worker token cannot touch what the other features keep in the same Qdrant. Inside that collection it is not limited. A token is at least 32 visible ASCII characters (no space, control character or non-ASCII character), and the two differ. The chart never generates a token: make each with `openssl rand -hex 32`.

**What the plugin answers.**

| Request | Answer |
|---|---|
| no `Authorization` header, a scheme other than `Bearer`, an empty token, a wrong token, or two `Authorization` headers (even when one of them is valid, in either order) | **401**, `WWW-Authenticate: Bearer`, body `{"error":"Unauthorized"}`, decided before the request body is read |
| no valid token, with `Expect: 100-continue` | the same **401**, and no `100 Continue`: the caller is not invited to send a body. With a valid token the plugin sends `100 Continue` and then answers as it would without the header |
| the worker token, `invoke` of a tool outside its list | **403**, body `{"error":"Forbidden"}`; the tool does not run |
| the worker token, `invoke` of a tool of its list on a `collection` other than `knowledge-base`, or with none where the tool takes one | the same **403**; the tool does not run |
| either token, a body over the [limit](#plugin-request-body-limit) | **413**, `Connection: close`, body `{"error":"Request body exceeds the limit of 65011712 bytes"}` (the number is the limit in force); no tool runs |
| either token, `describe` | the plugin's name, version and tool list |
| `GET /health`, `GET /ready` | 200 with no token: the kubelet's probes send none |

No body repeats anything the caller sent, and the plugin's own log lines never hold a token or a request body. The plugin writes one such line for every refusal (`plugin_auth_refused` for a 401, `plugin_tool_denied` or `plugin_collection_denied` for a 403, `plugin_body_too_large` for a 413; see [the plugin refuses calls](../../troubleshooting.md#the-agentic-tools-plugin-refuses-calls-or-does-not-start-github-issue-619)). The caller logs a warning only when its discovery is refused, so the plugin's log is where to look for a refusal of any other call. The statuses, headers and bodies above are what the plugin answered when it was started from source with throwaway tokens and called with `curl`, outside any cluster (a cluster run was not possible here).

#### Plugin request body limit

The plugin reads at most `AGENTIC_TOOLS_MAX_BODY_BYTES` bytes of the body of `POST /execute` (GitHub issue #643); before, it read a body of any size into memory. A longer body gets the 413 above: from its `Content-Length` before any of it is read, else as soon as the bytes read cross the limit. With `Expect: 100-continue` and a declared length over the limit there is no `100 Continue`. A call with no valid token is answered 401 first, whatever its size. The plugin writes one `plugin_body_too_large` line, with the caller class and the limit.

The chart sets the variable to the server's own body cap plus 1 MiB, `6 × knowledge.validation.maxContentLength + 2 MiB`, and never below **65,011,712** bytes (the value with the default `maxContentLength` of 10485760, and also the plugin's default when the variable is unset). So the largest ingest the server accepts fits, however its characters are encoded; raising `maxContentLength` raises the limit, and lowering it does not lower it (the KB sync does not apply `maxContentLength`). A whole number set as `KNOWLEDGE_CONTENT_MAX_LENGTH` in `extraEnv` is what the server reads, so the chart derives the limit from it; it cannot read one set there with `valueFrom` or `$(VAR)`. That matters only if `extraEnv` also sets `KNOWLEDGE_INGESTION_MODE` to `direct`, since the chart's Job mode holds an ingest to 131,043 bytes whatever the maximum is; name `AGENTIC_TOOLS_MAX_BODY_BYTES` yourself then. To set another limit, name the variable in `plugins.agentic-tools.env`; your entry replaces the chart's. A value that is not a whole number above 0 gives the default, with a `plugin_body_limit_invalid` warning. A limit below what the server sends makes ingests of large documents fail: an ingest through the server answers HTTP 500 `INGEST_ERROR`, and the server's log has `Plugin returned HTTP 413`.

**The KB sync applies no content limit.** A synced file whose `knowledge_chunk` call is over the limit fails alone: the sync lists it with `Document chunking failed` (its log has `Plugin returned HTTP 413`), the version stored before stays active, and the other files are ingested. With the default limit that takes a file of about 60 MB or more. A plugin with the default 512 MiB of memory could chunk a little past that before this limit (22 million CJK characters, 65 MB) and ran out of memory not far above (30 million of them, or 64 million of ASCII), so to sync files that large raise `AGENTIC_TOOLS_MAX_BODY_BYTES` and `plugins.agentic-tools.resources.limits.memory` together.

The limit bounds the bytes of one request, not the memory the plugin uses for it, nor how many requests it reads at once. If the plugin's pod is killed for memory while ingesting large documents, raise `plugins.agentic-tools.resources.limits.memory`.

**It starts closed.** The plugin reads `AGENTIC_TOOLS_SERVER_TOKEN` and `AGENTIC_TOOLS_WORKER_TOKEN`. If either is missing, empty, shorter than 32 characters, not visible ASCII, or the two are equal, it writes one error line that names the variables and never a value, exits with status 1 and never listens. This is what a plugin started with neither variable wrote:

```text
{"level":"error","event":"plugin_auth_config_invalid","message":"Plugin authentication is not configured correctly: AGENTIC_TOOLS_SERVER_TOKEN is not set; AGENTIC_TOOLS_WORKER_TOKEN is not set. Set AGENTIC_TOOLS_SERVER_TOKEN and AGENTIC_TOOLS_WORKER_TOKEN to two different tokens of at least 32 visible ASCII characters (for example the output of \"openssl rand -hex 32\"), or set AGENTIC_TOOLS_AUTH_DISABLED=true to run without authentication."}
```

A plugin you run yourself (for example with `docker run`) needs the same two variables, or the opt-out below. On Kubernetes the chart reads them from the Secret with a `secretKeyRef` that is **not** optional, so a plugin pod whose Secret lacks a key is expected to stay in `CreateContainerConfigError` (its events name the key) instead of starting (Kubernetes' documented behaviour for a missing key that is not optional; the rendered Deployment was checked, a pod was not run); a key that exists but holds a token the plugin refuses ends in the error above, in the pod's log (when the chart owns the Secret, the render refuses such a value first, see below).

**The opt-out.** `plugins.agentic-tools.auth.enabled=false` keeps today's open plugin: the chart gives it `AGENTIC_TOOLS_AUTH_DISABLED=true` and no workload gets a token. Anything that can reach the plugin can then run any tool, `kubectl_apply` included, as before. Use it to keep the old behaviour while you provision tokens, not as a setting. The value must be a real boolean: `--set-string` makes the string `"false"`, which the chart refuses by name instead of reading as `false`. Rendered with `helm template nlp-ms charts --set plugins.agentic-tools.auth.enabled=false`, the plugin's `env` is:

```yaml
        env:
        - name: PORT
          value: "8080"
        - name: QDRANT_URL
          value: "http://nlp-ms-qdrant.default.svc.cluster.local:6333"
        - name: AGENTIC_TOOLS_MAX_BODY_BYTES
          value: "65011712"
        - name: AGENTIC_TOOLS_AUTH_DISABLED
          value: "true"
```

and no other object of that render has a token entry, a `tokenEnvVar` or a `checksum/plugin-auth` annotation. The plugin writes this at start:

```text
{"level":"warn","event":"plugin_auth_mode","mode":"disabled","message":"AUTHENTICATION IS DISABLED (AGENTIC_TOOLS_AUTH_DISABLED=true): any caller that can reach this port can run every tool, kubectl_apply included"}
```

**Where the tokens live: one owner for the Secret.** The two tokens are two more keys of the Secret named `secrets.name` (`nlp-ms-secrets`). The key names are `secrets.pluginServerToken.keyName` and `secrets.pluginWorkerToken.keyName`, the values `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token`. One owner per release writes the whole Secret, never two:

| | You own the Secret (no `secrets.*` value supplied: the default) | The chart owns the Secret (any `secrets.*` value supplied, such as `secrets.auth.token`) |
|---|---|---|
| Who writes the plugin keys | you, before the install or upgrade | Helm, from the two token values |
| What the chart renders | no Secret, and nothing in the render asks for a token | one Secret with every key |
| A missing plugin key | the render passes and the release shows `deployed`, because the chart cannot see your Secret; the plugin's `secretKeyRef`s are not optional, so its pod is expected to wait in `CreateContainerConfigError` (no pod was run here) | the render fails (below) |
| Typical setups | the integration runner, the dev scripts, GitOps and external-secrets setups | the Quick Start above |

Do not add keys by hand to a Secret the chart owns: Helm and you would both write one object. What Helm 3.20.2 did with such a mixture, observed against a real API server (it has no kubelet, so this is about the Secret and its patches, not about pods), is not a promise, and Helm 4's server-side apply was not checked:

- a key the chart does not render (one you added) **survived** an upgrade with identical values, an upgrade that changed a token, and a rollback;
- a hand edit of a key the chart **does** render, one of the two plugin tokens for example, was **reverted by any `helm upgrade`**, even one with identical values;
- a release whose chart-owned Secret came from `secrets.auth.token` alone, to which the operator had added both plugin keys by hand, was **refused** by the upgrade to this chart with `--reuse-values` and no token values (the render guard below; nothing changed), and the same upgrade **with** both token values overwrote the hand-added values with the chart's.

Eight values make the chart the owner: `secrets.auth.token`, `secrets.anthropic.apiKey`, `secrets.openai.apiKey`, `secrets.customEmbeddings.apiKey`, `secrets.aiProviderKey`, `secrets.dispatchToken.token`, `secrets.icMsBearerToken.token` and `secrets.idMsBearerToken.token`; the two plugin token values count too.

**The render guard.** When the chart owns the Secret and authentication is on, the render fails unless both token values are supplied and differ. A release that supplied only `secrets.auth.token` before this change is exactly that case. This is the real error from `helm template nlp-ms charts -f <(printf 'secrets:\n  auth:\n    token: "%s"\n' "$NLP_MS_AUTH_TOKEN")`, which exits with status 1 and prints nothing else:

```text
Error: execution error at (nlp-ms/templates/secret.yaml:8:19): The chart renders the Secret "nlp-ms-secrets" (a secrets.* credential value is supplied, so the chart owns every key of it) and plugins.agentic-tools.auth.enabled is true, so the plugin needs two different tokens. Choose one: (1) supply both secrets.pluginServerToken.token and secrets.pluginWorkerToken.token (for example openssl rand -hex 32 for each, in a values file that only you can read, not on the command line); (2) set plugins.agentic-tools.auth.enabled=false to keep an open plugin (see plugins.agentic-tools.auth in values.yaml for the risk); (3) supply no secrets.* value at all and manage the whole Secret yourself: add the keys "plugin-server-token" and "plugin-worker-token" to it before the upgrade.
```

Helm renders before it sends anything to the cluster, so a failed render changes nothing. With one token value, or two equal ones, the render fails with a message that names the values (for equal ones: `secrets.pluginServerToken.token and secrets.pluginWorkerToken.token hold the same value, but the plugin refuses to start with two equal tokens ...`), and it refuses two equal key names. A value that is only spaces or newlines counts as not supplied (and does not make the chart the owner of the Secret).

**The render also refuses a token the plugin would refuse.** When the chart owns the Secret and authentication is on, each value, after surrounding whitespace is trimmed, must be 32 or more characters, all visible ASCII, which is the plugin's own rule. Without that check the install would succeed and the plugin pod would crash-loop during `helm upgrade --wait`. This is the real error for two short, different values (`secrets.pluginServerToken.token: "short-one"`, `secrets.pluginWorkerToken.token: "short-two"`, next to `secrets.auth.token`), with exit status 1:

```text
Error: execution error at (nlp-ms/templates/secret.yaml:8:19): Plugin authentication is not configured correctly: secrets.pluginServerToken.token has fewer than 32 characters; secrets.pluginWorkerToken.token has fewer than 32 characters. The plugin refuses to start with such a value (it would crash-loop during the rollout), so the render stops here. After trimming, a token needs 32 or more characters, all visible ASCII (0x21 to 0x7E: no space, no control character, no non-ASCII character), for example the output of openssl rand -hex 32. The value is not printed here. Choose one: (1) supply a valid value; (2) set plugins.agentic-tools.auth.enabled=false to keep an open plugin (see plugins.agentic-tools.auth in values.yaml for the risk); (3) supply no secrets.* value at all and manage the whole Secret yourself.
```

A value with a space inside it fails the same way, with `contains a character that is not visible ASCII (a space, a control character or a non-ASCII character)` in place of `has fewer than 32 characters`. A U+0085 (NEL) in a value fails the same way, wherever it stands, at an edge included (the real message, for `"…\x85"` at the end of the server token in a values file, names `secrets.pluginServerToken.token` under the `contains a character that is not visible ASCII` clause). The chart looks for it in the value as supplied, because its `trim` removes a U+0085 at an edge (in a Helm template, `"abc\u0085" | len` was 5 and `"abc\u0085" | trim | len` was 3) and the plugin's JavaScript `trim` does not (`'abc\u0085'.trim().length` is 4), so a token that ended in one would pass the trimmed checks, be written to the Secret and be refused by the plugin at start. The message names the value (`secrets.pluginServerToken.token`) and never prints it. The check applies only when the chart owns the Secret: a Secret you own is not visible to the chart, so a bad token in it is still found by the plugin, at start (the error above, in the pod's log). With `plugins.agentic-tools.auth.enabled=false` the same values render.

**The plugin's own variables cannot be overridden through `env`.** The chart renders `plugins.agentic-tools.env` after its own `AGENTIC_TOOLS_*` entries and Kubernetes keeps the last entry of a name, so an `env` entry named `AGENTIC_TOOLS_AUTH_DISABLED` would switch authentication off while the install notes say it is enforced, and one named `AGENTIC_TOOLS_SERVER_TOKEN` or `AGENTIC_TOOLS_WORKER_TOKEN` would put a token into the Deployment in place of the Secret reference. The render fails when `plugins.agentic-tools.env` names one of the three (with authentication on or off, and for an external plugin, one with an `endpoint` and no `image`, as well), with `plugins.agentic-tools.env names AGENTIC_TOOLS_AUTH_DISABLED, but the chart owns that variable of the plugin: ...` (the real message from `--set 'plugins.agentic-tools.env[0].name=AGENTIC_TOOLS_AUTH_DISABLED' --set 'plugins.agentic-tools.env[0].value=true'`, which points to `auth.enabled` and the `secrets.*` values, and never prints the entry's value). With two or three of the names the message lists each name once, in the order of the list, and reads in the plural: `plugins.agentic-tools.env names AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN, but the chart owns those variables of the plugin: env entries of those names are rendered after the chart's and override them, ...` (the real start of the message for two entries). The chart cannot read `envFrom` at render time (`charts/values.yaml` says so), so it cannot check it: do not put those three names in a ConfigMap or Secret that `plugins.agentic-tools.envFrom` reads. An `envFrom` source that carries `AGENTIC_TOOLS_AUTH_DISABLED=true` would open the plugin while the install notes say authentication is enforced: the plugin, run as a local process with that variable **and** two valid tokens, answered a `describe` with no `Authorization` header with 200 and wrote the warning above. What Kubernetes does with such a name arriving through `envFrom` was not run here; after an install, look for that warning in the plugin's log.

**`env` and `envFrom` must be lists, and every `env` entry a map with a name.** The guard above reads the name of every entry of `plugins.agentic-tools.env`, so the render also fails for what it cannot read, whenever the plugin is enabled: with authentication on or off, and for an external plugin as well (an external plugin with `env: {}` and one with a string entry were both refused; a plugin with `enabled: false` is not checked). Nothing is sent to the cluster. Two checks:

- **`env` or `envFrom` is not a list** (and not unset). `env: {}` and `envFrom: {}`, the usual cause, rendered without an error before #619 (checked against the chart of `main`) and now fail: this is part of the breaking change. What clears it depends on how you install or upgrade:
  - **A values file for an install or `helm template`:** write `env: []` (and `envFrom: []`), or leave the key out.
  - **An upgrade that carries at least one values flag (`-f` or `--set`) and does not use `--reuse-values`:** Helm 3.20.2 does not reuse the stored values then (`-f` alone and `--set` alone were each run; `--set-json` is a values flag of the same kind but was not run on its own), so write `env: []` (and `envFrom: []`) or leave the key out, **and give every other value the release needs again**, because a values flag also drops every other stored value. Observed against a bare kube-apiserver: 8 forms were accepted (an internal and an external plugin, two ways of supplying the other values, each with the key left out and with `env: []` and `envFrom: []`), and the stored values then held no `env` and no `envFrom`, or `[]`. One `--set ai.model=...` and nothing else dropped the stored values, and the render went on to something the bare API server refused for an unrelated reason.
  - **A plain `helm upgrade` with no values flag at all:** Helm 3.20.2 reuses the stored values, so a release that stores `env: {}` is refused with the same error, which names `plugins.agentic-tools.env`, and the release is unchanged (observed for an internal and an external plugin, also when the release stores the two plugin tokens; a release that stores `env: []` was accepted the same way, which shows that the stored value is what is read). Leaving the key out does not help here.
  - **An upgrade with `--reuse-values` on a release that stores the value** (`env: {}` was accepted before #619, so a release of `main` can store it): pass `--set-json 'plugins.agentic-tools.env=[]'` (for a stored `envFrom`, `--set-json 'plugins.agentic-tools.envFrom=[]'`), the form the message gives, or put `env: []` in a values file passed with `-f`: both were accepted over a stored `{}`, for an internal and an external plugin, and after the `-f` form the stored value was `[]` (after `--set-json` over a stored `{}` the stored value was not read; after `--set-json` over a string, a number, a bool and a non-empty map it was `[]`, as below). The message names one key at a time: a release that stores both `env: {}` and `envFrom: {}` is refused for `env` first and then for `envFrom`, so a values file that holds only `env: []` is refused for `envFrom`, and a file that holds both is accepted. Removing the key from your values, setting it to `null` (with `--set-json` or in a values file) and `--reset-then-reuse-values` do **not** drop a stored value: on Helm 3.20.2, against a bare kube-apiserver, each of them was refused again with the same error, and only a list was accepted (`--reset-values` with every value given again was accepted too, and the stored values then held no `env`). So the first upgrade of such a release with `--reuse-values` is refused even when you change no env value; this is part of the breaking change too.
  - **The same, over a stored string, number or bool:** an external plugin of `main` accepts any shape of `env`, so a release can store one of these (an internal plugin cannot). The upgrade with `--reuse-values` is refused with the error naming the kind (`is a string`, `is a float64`, `is a bool`) and the release is unchanged, and `--set-json 'plugins.agentic-tools.<key>=[]'` was accepted and stored `[]`. Observed for `env` with a string, a number and a bool, and for `envFrom` with a string. Not observed: a values file with `env: []` over a stored string, number or bool, and `envFrom` with a number or a bool.
  - **An upgrade with `--reuse-values` over a stored non-empty map** (an external plugin of `main` can store one, such as `env: {SOME_NAME: ...}`; its `env` is not used by any Deployment, because an external plugin has none): `[]` replaces it, with `--set-json` or with `env: []` in a `-f` file (both were accepted, the release `deployed`), **and Helm prints the stored map, values included, on stderr**, in `coalesce.go:316: warning: cannot overwrite table with non table for nlp-ms.plugins.agentic-tools.env (map[SOME_NAME:<value>])`: three such lines per key (one without the `nlp-ms.` prefix and two with it), so six for two keys. Observed: stdout, the new revision's stored values and its manifest hold no value; the refused upgrade prints no map; a stored `{}` prints `map[]` and nothing else. The map stays in the old revision's stored values (not examined further). So look at `helm get values <release>` first, and if the map holds anything you do not want in a CI log, upgrade with `--reset-values` and every value given again: that printed no `coalesce.go` line (with or without the `--set-json`).

  This is the real error for `plugins.agentic-tools.env: {}` (in a values file with the two plugin token values, as obviously fake placeholders of 32 or more characters, so that the error is the shape error and not the token error), from `helm template nlp-ms charts -f <values file>`, with exit status 1 (for a map Helm 3.20.2 also prints two `coalesce.go:319: warning: destination for nlp-ms.plugins.agentic-tools.env is a table. Ignoring non-table value ([])` lines before it):

  ```text
  Error: execution error at (nlp-ms/templates/secret.yaml:8:19): plugins.agentic-tools.env is a map, but it must be a list (or unset). The chart keeps the variables it owns (AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN) out of the plugin's env by checking the entries of that list, and it cannot vouch for any other shape. Write it as a list: env: [] is an empty list and is accepted. On an upgrade with --reuse-values a stored value is not dropped by deleting the key or by setting it to null, so pass --set-json 'plugins.agentic-tools.env=[]'. The value is not printed here.
  ```

  The message gives the fix for the key it is about, so the same render with `plugins.agentic-tools.envFrom: "x"` (a string) says `plugins.agentic-tools.envFrom is a string` and ends `Write it as a list: envFrom: [] is an empty list and is accepted. ... so pass --set-json 'plugins.agentic-tools.envFrom=[]'. The value is not printed here.` A number reads `is a float64` (the kind is Go's). Rendered with Helm 3.20.2, the same values file with `env: []` in place of `env: {}` rendered (exit status 0), and so did the `env: {}` file with `--set-json 'plugins.agentic-tools.env=[]'` added. The chart cannot read what `envFrom` points to, but it does check that it is a list.
- **An `env` entry is not a map with a non-empty string `name`.** The chart cannot tell which variable such an entry sets, so it stops at the first one, even when an earlier entry names a variable the chart owns. This is the real error for a values file whose `plugins.agentic-tools.env` is `- name: LOG_LEVEL` with `value: debug`, then the string `"LOG_FORMAT=json"`, with exit status 1 (the number is the position in the list, counted from 0):

  ```text
  Error: execution error at (nlp-ms/templates/secret.yaml:8:19): plugins.agentic-tools.env[1] is a string, but each entry must be a map with a string name. The chart keeps the variables it owns (AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN) out of the plugin's env by reading the name of every entry, and it cannot vouch for an entry it cannot read. Write the entry as a map with a name (lower case) and a value or a valueFrom, or remove it. The value is not printed here.
  ```

  The same sentence opens with `is a slice` (a list inside the list), `is a float64` (a number), `is a bool` or `is null` for the other entries that are not maps; `is a map with no name` for a map with no `name`, a `name: null` or a capitalised `Name`; `is a map whose name is a float64` (a number as the name, likewise `slice` for a list) and `is a map whose name is empty` for a `name: ""`. Each of these was rendered with Helm 3.20.2. The message never prints the entry's value: a render with a marker string in a string entry, in the key and value of a map-valued `env`, and in the `value` of an entry whose `name` was a number never had the marker in its output.

  **"Remove it" on a release that stores the list.** An external plugin of `main` accepts any `env` content, so a release of `main` can store a list with a bad entry in it. Under `--reuse-values` a stored list is not dropped by deleting the key or by setting it to `null`: only a list replaces it. So if the bad entry was the only one, pass an empty list with `--set-json 'plugins.agentic-tools.env=[]'`, not a deleted key or `null`. Observed with Helm 3.20.2 against a bare kube-apiserver, for an external plugin of `main` (installed from `main`'s chart) whose stored list held one entry: with a string as that entry, `--reuse-values` and no env value was refused (`env[0] is a string`) and `--set-json 'plugins.agentic-tools.env=[]'` was accepted (revision 2); with a map with no name (a capitalised `Name`) as that entry, `--reuse-values` and no env value was refused (`env[0] is a map with no name`), and so was `--set-json 'plugins.agentic-tools.env=null'`, with the same error (the stored values still held `env`). Not observed: a values file with `env: []` or `env: null` over a stored list (both were observed over a stored `{}`: `env: []` was accepted and `env: null` was refused), and `--set-json 'plugins.agentic-tools.env=[]'` over a stored map with no name.

When the chart owns the Secret, its `data` has the keys `plugin-server-token` and `plugin-worker-token` next to the others, and in a render with both token values no other object contains either value.

**The chart restarts the pods when it owns the Secret.** A changed Secret does not restart a Deployment, so with a chart-owned Secret and authentication on, the pod templates of the plugin Deployment and of the server Deployment carry `checksum/plugin-auth`, the SHA-256 of the two token values:

```yaml
      annotations:
        checksum/plugin-auth: <64 hex characters: SHA-256 of the two token values>
```

In a `helm template` run with two throwaway values the same value was on both pod templates, rendering again with one of them changed gave a different value, and rendering again with the same two gave the same one. It is absent when you own the Secret, because there is nothing the chart can hash, and absent with `plugins.agentic-tools.auth.enabled=false`. Against a real API server (no kubelet), `helm upgrade` with one token changed moved the annotation on **both** Deployments and raised both generations by one, and an upgrade with identical values left the annotation and the generations alone; that the pods then roll was not observed. The annotation is a hash of high-entropy values, so use tokens made with `openssl rand -hex 32`: a hash of a guessable token lets anyone who can read Deployments test guesses offline.

**What each caller is given.** Every workload that calls the plugin reads its own class's token from the Secret into the variable `PLUGIN_AUTH_AGENTIC_TOOLS` with a `secretKeyRef` (`optional: true`, so a missing key gives a named, immediate error in the caller instead of a pod that will not start), and its plugin config names that variable in `tokenEnvVar`. The chart renders the variable and `tokenEnvVar` together or not at all. The server's plugin ConfigMap carries no token:

```json
[{"name":"agentic-tools","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS","url":"http://nlp-ms-agentic-tools:8080"}]
```

The KB reconcile CronJob (the KB sync CronJob and its hook Job are the same) has, from `helm template nlp-ms charts --show-only templates/kb-reconcile-cronjob.yaml`:

```yaml
            - name: NLP_MS_PLUGINS_CONFIG
              value: "[{\"name\":\"agentic-tools\",\"required\":true,\"tokenEnvVar\":\"PLUGIN_AUTH_AGENTIC_TOOLS\",\"url\":\"http://nlp-ms-agentic-tools.default.svc.cluster.local:8080\"}]"
            - name: PLUGIN_AUTH_AGENTIC_TOOLS
              valueFrom:
                secretKeyRef:
                  name: "nlp-ms-secrets"
                  key: "plugin-worker-token"
                  optional: true
```

The server container has `PLUGIN_AUTH_AGENTIC_TOOLS` from `plugin-server-token` the same way. The knowledge ingestion Job is built by the server, not by the chart: the chart gives the server `KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME` (the worker-token key name, `plugin-worker-token` by default), and the server puts a `secretKeyRef` to that key, never the token's value, on the Job and `tokenEnvVar` in the Job's plugin config. The server fails the ingest before it submits a Job if that variable is set and `KNOWLEDGE_INGESTION_SECRET_NAME` is not.

**The NetworkPolicy.** With the plugin deployed, `plugins.agentic-tools.networkPolicy.enabled` (default `true`) makes the chart render one NetworkPolicy, `<release>-agentic-tools`, that limits who can connect to the plugin. From `helm template nlp-ms charts --show-only templates/plugin-networkpolicy.yaml`, without the chart's metadata labels:

```yaml
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: "agentic-tools"
      app.kubernetes.io/instance: nlp-ms
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app.kubernetes.io/name: "nlp-ms"
              app.kubernetes.io/instance: nlp-ms
              app.kubernetes.io/component: server
        - podSelector:
            matchLabels:
              app.kubernetes.io/name: "nlp-ms"
              app.kubernetes.io/instance: nlp-ms
              app.kubernetes.io/component: kb-sync
        - podSelector:
            matchLabels:
              app.kubernetes.io/name: "nlp-ms"
              app.kubernetes.io/instance: nlp-ms
              app.kubernetes.io/component: kb-reconcile
        - podSelector:
            matchLabels:
              app: nlp-ms
              component: knowledge-ingestion
      ports:
        - protocol: TCP
          port: 8080
```

Pods of the release's namespace with one of those four label sets can connect, and only to the plugin's port (it follows `plugins.agentic-tools.port`). With `plugins.agentic-tools.networkPolicy.enabled=false` the render has no NetworkPolicy. What it does **not** do:

- **It does nothing on a network plugin (CNI) that does not enforce NetworkPolicy.** The cluster accepts the object and ignores it. The bearer token is the control that always applies; the policy is defence in depth. CI does not prove that the policy blocks a connection: the tests check the policy's content and, for a pod that has no token, that the call fails and nothing is applied, not which layer stopped it. The integration cluster's own network plugin did enforce it when checked by hand on 2026-12-16 (kindnetd, Kind v0.31.0): a pod with none of the four label sets timed out against the plugin's `/health`, and a pod with the KB sync labels got 200.
- **It has no egress rule.** The plugin needs the Kubernetes API, Qdrant and DNS, and a policy for its outgoing traffic is a larger decision that this change does not make.
- **A label is not an identity.** Anyone who can create a pod in the namespace can give it an allowed label, and still has to know a token. NetworkPolicies add up, so another policy in the namespace can allow more.
- **The ingest Job's labels are not release-scoped.** The server sets them in code (`app: nlp-ms`, `component: knowledge-ingestion`, no release label), so two releases in one namespace admit each other's ingest Jobs, and only the token separates them.
- **It does not block the plugin's own node.** A `hostNetwork` pod on the node the plugin runs on can connect (the same rule admits the kubelet's probes), and by that rule so can a process on the node, which was not run separately; only the token stops them.

**Check your own network plugin.** The policy was run on an enforcing CNI twice, with Calico v3.33.1 on a two-node Kind cluster (commands and output on GitHub issue #694): on commit `b227d0e5` of this change, and again on `main` at `bef51f78` after it merged. In the first run every unlisted pod tried on the pod network was blocked, the four sources connected from the plugin's node and from the other one, the kubelet's probes (`GET /health`, `GET /ready`) passed and `kubectl port-forward` to the plugin worked. A `hostNetwork` pod on the plugin's node connected, and `POST /execute` without a token still answered it 401; the same pod on the other node was blocked. The second run gave the same results with fewer placements: the ingest Job ran on the plugin's node and on the other one, every other source and the plugin's probes on one node only. Cilium and other plugins, and Calico's eBPF data plane, were not run, and which of this carries over is CNI-dependent. After an install on a cluster that enforces policies, check that the plugin pod becomes Ready; set `networkPolicy.enabled=false` if the policy blocks what it should not.

#### The token travels as plaintext HTTP

The plugin serves plain HTTP, and every caller sends its bearer token over it (GitHub issue #646). Whoever can read the packets between a caller's pod and the plugin's pod can read the token, and the request and the answer with it. This section says what the code and the chart do, what limits that and what does not, and what you can do today. The facts come from the code and from `helm template` (Helm 3.20.2); no cluster was run and no packet was captured.

**What the code and the chart do.**

- *The plugin has one listener, and it is HTTP.* `packages/agentic-tools/src/index.ts` starts it with `createServer` from `node:http`, and nothing under `packages/agentic-tools/src` refers to `node:https` or `node:tls`:

  ```text
  $ grep -h -E "createServer|node:http" packages/agentic-tools/src/index.ts
  import { createServer, Server } from 'node:http';
    const server = createServer(createRequestHandler(authConfig, maxBodyBytes));
  $ grep -rn -E "node:https|node:tls|from .https.|\btls\b" packages/agentic-tools/src; echo "exit=$?"
  exit=1
  ```

- *Its Service is a `ClusterIP` with one port, named `http`.* The `spec` of the Service in `helm template nlp-ms charts --show-only templates/plugin-deployment.yaml`:

  ```yaml
  spec:
    type: ClusterIP
    selector:
      app.kubernetes.io/name: "agentic-tools"
      app.kubernetes.io/instance: nlp-ms
    ports:
    - port: 8080
      targetPort: 8080
      protocol: TCP
      name: http
  ```

- *The callers send the header to an `http://` URL.* `src/core/plugin-client.ts` sets the header and posts to the `url` of the plugin's entry:

  ```text
  $ grep -h "headers.Authorization" src/core/plugin-client.ts
          headers.Authorization = `Bearer ${token}`;
  ```

  For the built-in plugin the chart writes that URL as `http://` in two helpers of `charts/templates/_helpers.tpl`. `nlp-ms.pluginsConfig` writes the server's own entry in its plugin ConfigMap, as `http://<release>-agentic-tools:<port>`. `nlp-ms.pluginUrl` writes `http://<release>-agentic-tools.<namespace>.svc.cluster.local:<port>` for the KB reconcile and KB sync CronJobs and, as `KNOWLEDGE_INGESTION_PLUGIN_URL` of the server Deployment, for the ingest Jobs the server creates. In a default render (the KB sync is off by default, `knowledgeSync.enabled: false`), the three long forms are that `KNOWLEDGE_INGESTION_PLUGIN_URL`, the KB reconcile CronJob, and the expression of the Job admission policy that restates the Job's environment:

  ```text
  $ helm template nlp-ms charts | grep -o -E 'http://nlp-ms-agentic-tools[^"\\ ]*' | sort | uniq -c
        1 http://nlp-ms-agentic-tools:8080
        3 http://nlp-ms-agentic-tools.default.svc.cluster.local:8080
  ```

  For a plugin you declare with `endpoint`, both helpers pass your `endpoint` on as written. Whether the client verifies the certificate of an `https://` endpoint was not checked here.

**Who can read the token, and what a captured token does.** HTTP is not encrypted, so the `Authorization` header, the request body and the answer can be read by whatever can observe the traffic between the two pods. The issue names the positions that could: a compromised node, a privileged pod with host networking, and a network plugin (CNI) that does not encrypt. None of them was tried here, so whether a given position sees this traffic on your cluster is not verified here: it depends on your CNI and your nodes.

A captured token can be replayed. `authenticate` in `packages/agentic-tools/src/auth.ts` decides the caller's class from the `Authorization` header alone: it hashes the presented token with SHA-256 and compares the digest, with `timingSafeEqual`, to the digests of the two tokens the plugin read from its environment when it started. The check reads nothing else, and a search of `auth.ts` and `server.ts` for a nonce, timestamp, expiry, signature or replay check finds none:

```text
$ grep -n -i -E "nonce|expir|timestamp|jti|hmac|signature|replay" packages/agentic-tools/src/auth.ts packages/agentic-tools/src/server.ts; echo "exit=$?"
exit=1
```

So a captured token works until the plugin is started with a different value; nothing in the plugin expires it. What it opens is the reach of its class (the table under "Two credentials"): the server token all 17 tools, `kubectl_apply` included, and the worker token seven tools: `knowledge_chunk` takes no collection, and the other six run only on the `knowledge-base` collection. A token names a class, not a pod: every pod of a class sends the same value, so the plugin cannot tell a captured token from the real caller's.

**What limits this today, and what does not.**

- *Limits.* On a CNI that enforces NetworkPolicy, the chart's policy limits which pods can open a connection to the plugin (see **The NetworkPolicy** above). The Service is a `ClusterIP`, and none of the chart's Ingress, HTTPRoute and Gateway templates (`ingress.yaml`, `httproute.yaml`, `gateway.yaml`) names the plugin: `grep -l agentic-tools charts/templates/*.yaml` lists the plugin's own template, the workloads that call it, and three policies (`job-admission-policy.yaml`, `plugin-networkpolicy.yaml`, `qdrant-networkpolicy.yaml`). The worker token reaches seven tools, six of them only on the `knowledge-base` collection, so a captured worker token opens less than a captured server token.
- *Does not limit.* A NetworkPolicy decides who may connect. It does not encrypt, and it does not hide the traffic from something that can observe the node network. A CNI that does not enforce NetworkPolicy ignores it. For Kind, `tests/integration/infrastructure/kind-test.yaml` has no `networking:` section, so the integration clusters use Kind's default CNI, and the hand check of 2026-12-16 described above (a pod without the allowed labels was blocked) ran on Kind v0.31.0; `devbox.json` pins `kind@0.32.0` now, and that check was not repeated on it here. No integration test asserts that the policy blocks. No token expires, and nothing ties a token to a pod, an address or a connection.

**What you can do today.** Each option below is stated as it is documented or read in this repository, not as something tested here unless the last column says so.

| Option | What it changes | What it leaves open | Checked in this repository |
|---|---|---|---|
| Run a CNI that enforces NetworkPolicy | The chart's policy then applies: only the server, KB sync, KB reconcile and ingest Job pods can open a connection to the plugin's port | It does not encrypt, and a label is not an identity (see **The NetworkPolicy** above). Whether your CNI can also encrypt pod-to-pod traffic is a property of that CNI | The policy was run on Calico v3.33.1 (GitHub issue #694) and, in part, by hand on kindnetd (see **Check your own network plugin** above). No other CNI, and no CNI that encrypts, was run: not verified here |
| Put the plugin and its callers inside a service mesh that provides mutual TLS | The idea is that the mesh, not the plugin, encrypts and authenticates the connection between two pods | Every pod that calls the plugin would have to be covered: the server, the KB sync CronJob and its hook Job, the KB reconcile CronJob, and the ingest Job pods the server creates at run time. The token is still sent, and still valid | No mesh was tested here: nothing in the chart or the tests configures one for the plugin's traffic. Whether one works with the chart's pods and policies is not verified here |
| Keep the two token values secret and rotate them | A rotated value stops a captured token working once the plugin has restarted with the new one; a value kept out of command lines, logs and version control is harder to leak by other routes | It does not stop a capture on the wire, and a token has no expiry of its own: it is good until you rotate it | The chart takes the values as `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token`, or reads the keys `plugin-server-token` and `plugin-worker-token` from a Secret you own. The steps are in the **Rotation** paragraph of [Changing who owns the Secret](#changing-who-owns-the-secret) |
| Do not expose the plugin Service outside the cluster | Keep the chart's `ClusterIP` Service and add no Ingress, HTTPRoute, `NodePort` or `LoadBalancer` for it yourself | It says nothing about the path inside the cluster, which stays plain HTTP | The Service render and the `grep -l` above |

Serving TLS from the plugin itself is not available today: the plugin has no HTTPS listener (above), and a search of the plugin's templates (`plugin-deployment.yaml`, `plugin-configmap.yaml`, `plugin-networkpolicy.yaml`) and of the `plugins:` block of `charts/values.yaml` for `tls`, `https` and `cert` finds nothing.

#### Install and upgrade, in this order

The plugin does not start without its keys, a server that started without its token keeps none, and the server stops looking for the plugin after 10 minutes, so the order matters.

1. **Make two different tokens**, for example `openssl rand -hex 32` for each.
2. **Find out who owns the Secret.** If your release supplies no `secrets.*` value (the integration runner, the dev scripts, GitOps and external-secrets setups), you own it: add `plugin-server-token` and `plugin-worker-token` to the Secret named `secrets.name` (the names are configurable with `secrets.pluginServerToken.keyName` and `secrets.pluginWorkerToken.keyName`) **before** the upgrade, and pass no token to Helm. If it supplies at least one `secrets.*` value (for example `secrets.auth.token`), the chart owns it: pass both token values with the upgrade, in a values file that only you can read so they stay out of `ps` output (`-f <(printf ...)`, as in [Step 2](#step-2-install-the-server)), and again with `--reuse-values`, because the old release's values do not hold them. Do not add keys to that Secret by hand. Without both values the render fails, naming them, before anything in the cluster changes.
   - **If you own the Secret and the upgrade runs without the keys**, the new plugin pod waits in `CreateContainerConfigError`, naming the missing key, and the old plugin keeps serving. The new server pod becomes Ready all the same, but it has no token: the new server cannot use any plugin, the old one included, until it is restarted (step 6).
3. **Or set `plugins.agentic-tools.auth.enabled=false`** to keep today's open plugin until you have tokens.
4. **Run `helm upgrade --wait --timeout <enough for an image pull>`.** The plugin, the server and the CronJobs are changed together. With `--wait`, Helm waits for the Deployments to be Ready before it runs the post-upgrade hook of KB sync (the hook exists only when `knowledgeSync.enabled` is `true`); without it the hook starts as soon as the objects are applied, before the plugin is Ready, its worker tries for about a minute (6 attempts, 10 seconds apart) and exits, and a failed hook fails the release. Both halves of that were observed on an upgrade with Helm 3.20.2 against a real API server that has no kubelet, so no Deployment ever became Ready: without `--wait` the hook Job existed about 2 seconds into the upgrade while none of the three Deployments was Ready; with `--wait` the upgrade ended with `Error: UPGRADE FAILED: context deadline exceeded` and the hook Job had never been created.
   - **A release of `main` that stores `plugins.agentic-tools.env: {}` or `envFrom: {}` is refused by an upgrade with `--reuse-values`, even when you change no env value, and by a plain `helm upgrade` with no values flag (Helm reuses the stored values then)**. With `--reuse-values`, pass `--set-json 'plugins.agentic-tools.env=[]'` or `env: []` in a values file (the same for `envFrom`; the message names one key at a time, so a release that stores both needs both). If the stored value is a non-empty map, Helm prints it on stderr when `[]` replaces it under `--reuse-values`. Without `--reuse-values`, an upgrade that carries a values flag does not reuse the stored values, so every value the release needs must be given again; with `--reset-values` and `--set-json 'plugins.agentic-tools.env=[]'` over a non-empty map nothing was printed, and a values-flag upgrade without reuse over a non-empty map was not run. The paragraph "`env` and `envFrom` must be lists" in [Plugin authentication](#plugin-authentication) has the details.
   - **The hook Job tries twice.** It has `backoffLimit: 1`, so a failing hook makes two pod attempts, each about a minute (the measured worker exit is 57 seconds), and the Job fails after roughly two minutes or more; the Job-level time was not measured. Helm's default `--timeout` of five minutes covers that. A shorter `--timeout` can end the upgrade with `timed out waiting for the condition` in place of the worker's failure: that text was seen from a hook whose Job never finished under a 25-second `--timeout`.
   - For the length of the rollout an old server pod, or an ingest Job that one built, meets the new plugin with no token and gets 401: an ingest started in that window fails and can be run again. How long that window lasts depends on your rollout. That the pods roll, and what an old server pod does against the new plugin, was **not observed**: only the plugin's answers were (a `describe` with no header gets 401, `/health` and `/ready` stay open).
5. **Check the result.** `--wait` gates the plugin's readiness, not the server's discovery of it. Read the server's log for the plugin: a refused discovery is a warning line that names the plugin and the status (see [the plugin refuses calls](../../troubleshooting.md#the-agentic-tools-plugin-refuses-calls-or-does-not-start-github-issue-619)), and run one ingest.
6. **If the upgrade failed**, because the plugin pod never became Ready or the KB sync hook could not find the plugin, fix the keys (you own the Secret) or the values (the chart does), then run `helm upgrade --wait` again, or `helm rollback`.

   **With a Secret you own, then restart the server Deployment**, whenever the upgrade ran without the keys, however soon you added them:

   ```bash
   kubectl --namespace nlp-ms rollout restart deployment/nlp-ms
   ```

   Here `nlp-ms` is both the namespace and the server Deployment of a release called `nlp-ms`. Use your release's namespace, and its server Deployment: `<release>-nlp-ms` for a release whose name does not contain `nlp-ms`, or what `fullnameOverride` gives.

   The upgrade that lacked the keys had already rolled the server, and a server pod reads its token only when it starts. Adding a key to your Secret restarts nothing, and a second `helm upgrade` with the same values renders the same pod template, so it reports `deployed` and leaves those pods as they are. Neither that, nor a KB sync hook that passes (its pod is new and does read the keys), shows that the server has its token: read its log (step 5). Observed on a one-node Kind cluster (Kubernetes 1.36.1, Helm 3.20.2, GitHub issue #726), upgrading from a release with an open plugin: `helm upgrade --wait` with the keys missing ended with `Error: UPGRADE FAILED: context deadline exceeded`; after both keys were added the new plugin pod started by itself; a second `helm upgrade --wait` ended `deployed` with the same server pod, whose log still said `Plugin discovery failed because its credential variable is not set, is empty or is not a valid token`; after the restart it said `Plugin discovery complete: 1 plugin(s), 17 tool(s)`.

   What Helm 3.20.2 did, with the hook Job's status set by hand because no Job controller ran there: a hook Job that ended `Failed` with `BackoffLimitExceeded` made the upgrade end with

   ```text
   Error: UPGRADE FAILED: post-upgrade hooks failed: 1 error occurred:
   	* job nlp-ms-c-kb-sync-itest-init failed: BackoffLimitExceeded
   ```

   (the Job's name there belongs to the test release), left the release `failed`, and left the failed Job in place, because `hook-succeeded` deletes only a Job that succeeded. The next `helm upgrade` replaced the failed hook Job (`before-hook-creation`) and the release went back to `deployed`. A hook Job given a `Complete` status ended the upgrade with the release `deployed` and the Job deleted.

#### Changing who owns the Secret

This is not a plain value change: Helm deletes an object a later revision no longer renders. Copy first, switch the name, and keep the old Secret until you have accepted the result. What follows about Helm was observed with Helm 3.20.2 against a real API server that has no kubelet, so it is about the Secrets, the workloads' references and the Helm revisions; an ingest Job started during a switch was **not** observed, because no Job runs there.

- Stop whatever submits ingests and wait until no ingest Job is running (`kubectl get jobs -l component=knowledge-ingestion`). The chart cannot refuse a request, so stopping the callers is yours to do; an ingest that starts during the switch can fail with a configuration error or a 401 and is run again.
- *Chart-owned to yours:* create your Secret under a **new name** with every key the deployment uses, the plugin tokens included, copying the old Secret's data through a pipe so that no value is in an argument list, and **without Helm's ownership metadata**. The old Secret carries the annotations `meta.helm.sh/release-name` and `meta.helm.sh/release-namespace` and the labels `app.kubernetes.io/*` and `helm.sh/chart`; the copy made in the test dropped every annotation and label (a copy that keeps them was not tried):

  ```bash
  kubectl get secret <old-name> --namespace <namespace> --output json \
    | jq --arg name <new-name> 'del(.metadata.uid, .metadata.resourceVersion, .metadata.creationTimestamp, .metadata.annotations, .metadata.labels, .metadata.managedFields, .metadata.ownerReferences) | .metadata.name = $name' \
    | kubectl create --filename -
  ```

  Use `kubectl create` here, not `kubectl apply`. `apply` also stores the whole manifest, every credential's base64 value included, in the copy's `kubectl.kubernetes.io/last-applied-configuration` annotation: a second copy of every value, readable by whoever can read the Secret and by tools that hide `.data` but print metadata. Nothing updates that copy when you rotate a value with `kubectl patch` or `kubectl edit`, so after a rotation it still holds the old value. For `patch` this was observed: on a placeholder Secret copied with `apply`, a `kubectl patch --type merge` changed the live value, and the annotation still decoded to the old value (compared by digest, nothing printed). For `edit`, `--save-config` is off by default and its help text says the annotation is then unchanged; `edit` was not run. With `create` the second copy does not exist: on a placeholder Secret, kubectl v1.36.0's `create --dry-run=client -o yaml` printed no `annotations` under `metadata`, and `apply --dry-run=client -o yaml` printed `kubectl.kubernetes.io/last-applied-configuration` there (both against a local stub that answered only API discovery, because even a client-side dry run needs it; nothing was written). `create` also fails if a Secret of that name already exists, so it cannot overwrite one of yours. Run against an existing Secret of that name on the API server, it printed `Error from server (AlreadyExists): error when creating "STDIN": secrets "<name>" already exists` (the test's Secret name replaced by `<name>`), exited 1 and left the existing Secret as it was (compared by digest). On that API server a placeholder Secret made by `create` had no annotation at all, and one made by `apply` had `kubectl.kubernetes.io/last-applied-configuration` (the annotation keys were listed for both copies; the `apply` copy's annotation value was decoded and compared by digest, and no value was printed); the same `patch` on the `create` copy left it with no annotation, so there is no second copy to go stale. The Helm behaviour below was observed with a copy made by `kubectl create --filename -` and with one made by `kubectl apply --filename -`: the two gave the same results, for the owner change in both directions and for `helm.sh/resource-policy: keep`. Then upgrade with `secrets.name` set to the new name and every credential value blanked: the eight `secrets.*` values of the owner list above and the two plugin tokens (with `--reuse-values` the old release's values are kept unless you blank them, and the test did exactly that with a values file). Observed: Helm **deleted the old chart-rendered Secret** in that upgrade; the new Secret kept all four keys with unchanged values (compared by digest); the plugin, the server and the KB reconcile CronJob referenced the new name; no `checksum/plugin-auth` annotation was left.
- *Yours to chart-owned:* supply every credential in use as a `secrets.*` value, the two plugin tokens included, because the chart renders the new Secret only from values, and set `secrets.name` to a name no existing Secret has. Observed: the chart-rendered Secret appeared, your old Secret was untouched, the workloads followed the new name and the annotation appeared.
- **Never put the chart's Secret onto an existing one with `--take-ownership`.** Without it Helm refuses an install onto an existing Secret of the same name, and your Secret stays as it was. The real error, with the test's namespace and release name left out and the tail of the message cut:

  ```text
  Error: INSTALLATION FAILED: Unable to continue with install: Secret "nlp-ms-secrets" in namespace "<namespace>" exists and cannot be imported into the current release: invalid ownership metadata; label validation error: missing key "app.kubernetes.io/managed-by": must be set to "Helm"; annotation validation error: ...
  ```

  `helm install --take-ownership` (present in Helm 3.20.2) gets past it by making Helm adopt the Secret, and it **overwrote your values**: the `auth-token` value became the chart's.
- **Do not rely on `helm.sh/resource-policy: keep`.** Put on the chart-rendered Secret, it did keep the old Secret through the upgrade to your own (the Secret still carried its `meta.helm.sh/release-*` annotations), but a later `helm rollback` to the revision that renders it again failed with `Error: no Secret with the name "nlp-ms-secrets" found` and left the release `failed`: Helm does not adopt the orphan again.
- *Going back:* keep the old Secret until the new arrangement is accepted, then `helm rollback` points the workloads at the old name again. Chart-owned to yours: the rollback **re-created** the old Secret from the values stored in the old revision (all four values equal the originals) and left your new Secret where it was. Yours to chart-owned: the rollback **deleted** the chart-rendered Secret and pointed the workloads back at your old one, which therefore has to still exist. A server token rotated in the new chart-owned Secret, and an OpenAI key that was added only there, were lost with it.

**Rotation.** Tokens are read from the environment when a process starts, and Kubernetes does not restart pods for a changed Secret.

- *Chart-owned Secret:* change the value and run `helm upgrade --wait`. `checksum/plugin-auth` changes on the plugin and server pod templates (shown in a render above), so both Deployments get new pods together and no mixed generation is left. Watch it with `kubectl rollout status` on both.
- *Your Secret:* change it, then restart the plugin Deployment and the server Deployment one after the other, accepting a short window of 401s between them. Adding the two keys to such a Secret changed nothing in Kubernetes in the test (neither Deployment's generation moved and there is no checksum annotation to move), and a `helm upgrade` with unchanged values after a `kubectl rollout restart` kept its `kubectl.kubernetes.io/restartedAt` annotation, so it did not undo the restart or start another:

  ```bash
  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms-agentic-tools
  kubectl --namespace nlp-ms rollout restart deployment/nlp-ms
  ```

  The server Deployment is named after your release: `nlp-ms` for a release called `nlp-ms`, `<release>-nlp-ms` for one whose name does not contain `nlp-ms` (the plugin's is always `<release>-agentic-tools`).
- *CronJob pods and new ingest Jobs* read the token when their pod starts. A running ingest Job keeps the value it started with until it ends.
- *An upgrade that ran without the keys* leaves the server without a token: restart the server Deployment after you add them (step 6 above). A server that has its token needs a restart too if the plugin was not up within 10 minutes, because the server's background discovery gives up after that. End a rotation, as an upgrade, with a look at the server's log for the plugin.

#### Rollback, and removing the keys it leaves

`helm rollback` restores the previous plugin, which has no authentication, and the previous server, which sends no token, so roll all of them back together. No data, schema or stored object changes, and an ingest Job that already exists is not touched.

**The chart's own Secret loses the plugin keys; a Secret you own keeps them.** The older revision does not render them. From a chart-owned Secret the rollback removes them (run with Helm 3.20.2 and 4.2.0, from this chart back to the previous Secret template; objects only). With a Secret you own they stay, and so they do in a chart-owned Secret that was rolled back from a chart before GitHub issue #641, which wrote it with `stringData` (see [Removing or Changing a Credential](#removing-or-changing-a-credential)). The older plugin does not read them; they are tokens that nobody uses, readable by anyone with `get secrets`. If you will not upgrade again, remove them. A merge patch with `null` removes a key and carries no value (the key names are the defaults of `secrets.pluginServerToken.keyName` and `secrets.pluginWorkerToken.keyName`); on a real API server it removed both keys from a Secret and nothing else:

```bash
kubectl patch secret <secret-name> --namespace <namespace> --type=merge \
  --patch '{"data":{"plugin-server-token":null,"plugin-worker-token":null}}'
```

`kubectl edit secret <secret-name> --namespace <namespace>` and deleting the two lines does the same, but shows the values in your editor; it was not run here. With `secrets.name` pointing at a Secret you own, a `helm upgrade` afterwards still rendered and succeeded without the keys, and the plugin then waits for them (see the table above).

**What has been observed, and what has not.** The Helm side of the upgrade matrix above was run with Helm 3.20.2 (client-side three-way merge) against a real `kube-apiserver` and `etcd` with **no kubelet, scheduler or controller manager**: no Pod ever existed, Deployments never rolled or became Ready, Jobs never ran. Objects, patches, deletions, annotations, hook ordering and Helm's reactions are therefore observed. The KB sync and KB reconcile workers' behaviour against the plugin (the status in the log, the exit after about a minute) was run with the real worker and the real plugin as local processes, outside Kubernetes. **Not observed:**

- what pods do through an upgrade: that the plugin and server pods roll after a changed annotation, `CreateContainerConfigError` naming a missing key, an old server pod against the new plugin during a rollout, and an ingest Job started during an owner change;
- the NetworkPolicy on any network plugin but Calico v3.33.1 (see [Check your own network plugin](#plugin-authentication) above for what that run showed) and the test cluster's kindnetd, checked only for blocking one unlabeled pod and admitting one labeled one;
- Helm 4 and server-side apply (`helm upgrade --help` in Helm 3.20.2 has no `--server-side` flag), whose merge may treat the keys above differently;

**The integration tests** ran later: on 2026-12-16 the `infra` batch, `plugin-auth.test.ts` among it, and the `kb` batch, with ingest through the Job, ran on a one-node Kind v0.31.0 cluster. One test in each failed because the host had no Anthropic or OpenAI key (GitHub issues #709 and #635); the one of #635 is the KB sync fixture, so a sync run that ingests a file was not observed there.

## Who Can Connect to the Chart's Qdrant

The Qdrant the chart installs (`qdrant.enabled=true`, the default) takes no API key, and its pod serves a REST port (6333), a gRPC port (6334) and an internal port for replication (6335). Before GitHub issue #725 the chart also had no NetworkPolicy for it, so any pod in any namespace could read, change and delete the knowledge base, without the [plugin's token](#plugin-authentication) and whatever the plugin's own NetworkPolicy said.

`qdrant.networkPolicy.enabled` (default `true`) makes the chart render one NetworkPolicy, `<release>-qdrant`. From `helm template nlp-ms charts --show-only templates/qdrant-networkpolicy.yaml`, without the chart's metadata labels:

```yaml
spec:
  podSelector:
    matchLabels:
      app: qdrant
      app.kubernetes.io/name: qdrant
      app.kubernetes.io/instance: nlp-ms
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app.kubernetes.io/name: "agentic-tools"
              app.kubernetes.io/instance: nlp-ms
      ports:
        - protocol: TCP
          port: 6333
    - from:
        - podSelector:
            matchLabels:
              app: qdrant
              app.kubernetes.io/name: qdrant
              app.kubernetes.io/instance: nlp-ms
```

The first rule admits the `agentic-tools` plugin to the REST port. The second admits the release's Qdrant pods to each other on every port, for `qdrant.replicaCount` above 1, and with them the subchart's `helm test` Pod, which carries the same labels. Nothing else is needed in a default install: the server, the ingest Jobs and the KB sync and reconcile pods reach Qdrant only through the plugin. In a single-replica install on a Kind cluster, with a version check, a KB ingest, list and search, a reconcile run, a KB sync run and `helm test`, the only sources of a connection to Qdrant were the plugin, the `helm test` Pod and the node (the kubelet's readiness probe).

**What was checked** with the policy on, on a two-node Kind v0.31.0 cluster whose network plugin (kindnetd) enforces NetworkPolicy:

| From | 6333 | 6334 | 6335 |
|---|---|---|---|
| a pod with the plugin's labels, in the release's namespace (either node) | open | blocked | blocked |
| any other pod of the release's namespace, one with the server's labels included | blocked | blocked | blocked |
| a pod of another namespace, also with the plugin's or Qdrant's labels | blocked | blocked | blocked |
| a `hostNetwork` pod on the Qdrant pod's node | open | open | open |
| a `hostNetwork` pod on the other node | blocked | blocked | blocked |

Ingest, search and reconcile worked, `helm test` passed, `kubectl port-forward` to the Qdrant Service worked, and two replicas on two nodes formed a cluster and replicated a collection. With `qdrant.service.type=NodePort` the node port did not answer from outside the cluster; with the policy off it answered 200.

**What it does not do:**

- **It does nothing on a network plugin (CNI) that does not enforce NetworkPolicy.** The cluster accepts the object and ignores it, and then nothing protects the chart's Qdrant. Only kindnetd was run for this policy. How a CNI treats traffic from the node, a NodePort or a load balancer is its own.
- **It is not authentication.** Whoever is admitted can do everything, and a label is not an identity: anyone who can create a pod in the namespace can give it the plugin's labels. Anyone who can exec or port-forward into the plugin or Qdrant pods reaches Qdrant too.
- **NetworkPolicies add up.** Another policy in the namespace that admits more, such as one that allows all ingress, opens Qdrant again.
- **It has no egress rule.**

**Anything else of yours that connects to this Qdrant is blocked**: a Prometheus scrape (`qdrant.metrics.serviceMonitor`), an ingress controller (`qdrant.ingress`), a load balancer, a backup job or your own client. Admit it with a NetworkPolicy of your own. This one admitted a pod labelled `app.kubernetes.io/name: prometheus` in the namespace `monitoring` to port 6333, and no other pod of that namespace:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: nlp-ms-qdrant-prometheus
  namespace: nlp-ms
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: qdrant
      app.kubernetes.io/instance: nlp-ms
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
          podSelector:
            matchLabels:
              app.kubernetes.io/name: prometheus
      ports:
        - protocol: TCP
          port: 6333
```

**Upgrading.** `helm upgrade` adds the policy, also with `--reuse-values` (the absent value means on), and `helm rollback` to the earlier revision removes it. Before the upgrade, find what else connects to the chart's Qdrant and give it a policy. To keep the earlier behaviour set `qdrant.networkPolicy.enabled=false`; any pod that can reach Qdrant can then read and delete the knowledge base, and the install notes say so.

**Check it.** From the server's pod the call times out, and from the plugin's pod it answers. With the release name `nlp-ms`:

```bash
kubectl -n nlp-ms exec deploy/nlp-ms -c server -- node -e 'fetch("http://nlp-ms-qdrant:6333/collections",{signal:AbortSignal.timeout(8000)}).then(()=>console.log("reachable")).catch(e=>console.log("fetch failed:",e.name))'
kubectl -n nlp-ms exec deploy/nlp-ms-agentic-tools -- node -e 'fetch(process.env.QDRANT_URL+"/collections").then(r=>r.json()).then(j=>console.log("collections",j.result.collections.map(c=>c.name)))'
```

```text
fetch failed: TimeoutError
collections [ 'knowledge-base', 'test_collection' ]
```

(`test_collection` is left by `helm test`.)

### An API key as a second layer

The chart sets no key on its Qdrant. You can add one with a Secret of your own and the values below; the plugin then sends it.

```yaml
qdrant:
  env:
    - name: QDRANT__SERVICE__API_KEY
      valueFrom: {secretKeyRef: {name: qdrant-key, key: api-key}}
plugins:
  agentic-tools:
    env:
      - name: QDRANT_API_KEY
        valueFrom: {secretKeyRef: {name: qdrant-key, key: api-key}}
```

With these, a call to port 6333 without the key got 401 and a search through the server worked. Two limits:

- **Keep the NetworkPolicy.** The key does not protect the internal port: with it set, a gRPC call to 6335 with no credential still counted the points of the knowledge base's collection (without a key, the same kind of calls read a document and deleted it). Qdrant's documentation says the internal API is covered by the key only from version 1.20.0, and the chart runs 1.15.5.
- **`helm test` fails** with 401: the subchart's test Pod sends no key from these values.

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
  -f <(printf 'secrets:\n  pluginServerToken:\n    token: "%s"\n  pluginWorkerToken:\n    token: "%s"\n' \
    "$PLUGIN_SERVER_TOKEN" "$PLUGIN_WORKER_TOKEN") \
  --create-namespace \
  --namespace nlp-ms \
  --wait
```

The `secrets` values in this file make the chart create the whole Secret, and then the render fails unless both plugin tokens are supplied, so the command passes them in a second values file (see [Plugin authentication](#plugin-authentication); the same applies to every example in this section that sets a `secrets.*` value). With only this `values.yaml`, `helm template` stops with the error shown there and nothing is changed.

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

## Kubernetes RBAC

The chart creates one ServiceAccount for the `agentic-tools` plugin (`serviceAccount.create=true`, the default) and binds it to the rules below. The plugin pod is the only pod of the chart that mounts that account's token (a plugin of your own mounts it only if you set its `serviceAccountName` to this account): the server, Redis and local-embeddings pods run as the namespace's `default` account and mount no token at all (`automountServiceAccountToken: false`, GitHub issue #660), and neither does the knowledge ingestion Job (see [The knowledge ingestion Job](#the-knowledge-ingestion-job)). The server reaches Kubernetes only by calling the plugin's `kubectl_*` tools, so what the account may do is what those tools can do in your cluster.

Before GitHub issue #642 the account was bound, cluster-wide, to a ClusterRole that allowed every verb on every resource of every API group. By default the chart now grants it a few namespaced rules and four named reads, which cover the server's own Kubernetes calls (the cluster's built-in roles still give every authenticated account discovery and self-review on top): twelve fixed calls through the plugin, seven for the knowledge ingestion Job in the release namespace (`src/core/knowledge-ingestion-job.ts`), four for the `version` tool (`src/tools/version.ts`) and one for the opt-in telemetry (`src/core/telemetry/client.ts`). **This is a breaking change for anyone who used the plugin's kubectl tools for anything beyond those rules:** those calls now fail with `Forbidden`, see [What is not granted](#what-is-not-granted) and [Upgrading and rolling back](#upgrading-and-rolling-back). Creating Jobs stays allowed, and a Job can reach more than these rules list, so an admission policy limits the account to the ingestion Job: see [Job creation and the admission policy](#job-creation-and-the-admission-policy). What the account is refused, as this section describes it, assumes that no other binding names the account: a RoleBinding or ClusterRoleBinding of your own (see [Adding a few permissions](#adding-a-few-permissions)), or a change an administrator makes to the built-in bindings, adds to what the chart grants.

The rules in this section are real `helm template` output. A throwaway Kind cluster (Kubernetes v1.35.0) then checked what the account may and may not do: the commands ran as that account, impersonated with `kubectl --as`, and their real output is under [Checking what the account holds](#checking-what-the-account-holds), together with what that run did not cover (the plugin pod, `helm install`, `helm upgrade` and `helm rollback` among it).

### What the chart grants by default

```bash
helm template nlp-ms charts --namespace nlp-ms --show-only templates/role.yaml --show-only templates/rolebinding.yaml --show-only templates/clusterrole.yaml --show-only templates/clusterrolebinding.yaml
```

The output, with the labels and the comments of each object cut:

```yaml
# Source: nlp-ms/templates/role.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: "nlp-ms"
  namespace: "nlp-ms"
rules:
- apiGroups: ["batch"]
  resources: ["jobs"]
  verbs: ["get", "create", "delete"]
- apiGroups: [""]
  resources: ["pods"]
  verbs: ["get", "list"]
- apiGroups: [""]
  resources: ["pods/log"]
  verbs: ["get"]
---
# Source: nlp-ms/templates/rolebinding.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: "nlp-ms"
  namespace: "nlp-ms"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: "nlp-ms"
subjects:
- kind: ServiceAccount
  name: "nlp-ms"
  namespace: "nlp-ms"
---
# Source: nlp-ms/templates/clusterrole.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: "nlp-ms"
rules:
- apiGroups: ["apiextensions.k8s.io"]
  resources: ["customresourcedefinitions"]
  resourceNames: ["clusterpolicies.kyverno.io"]
  verbs: ["get"]
- apiGroups: ["admissionregistration.k8s.io"]
  resources: ["validatingwebhookconfigurations"]
  resourceNames: ["kyverno-resource-validating-webhook-cfg"]
  verbs: ["get"]
- apiGroups: ["apps"]
  resources: ["deployments"]
  resourceNames: ["kyverno-admission-controller"]
  verbs: ["get"]
- apiGroups: [""]
  resources: ["namespaces"]
  resourceNames: ["kube-system"]
  verbs: ["get"]
---
# Source: nlp-ms/templates/clusterrolebinding.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: "nlp-ms"
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: "nlp-ms"
subjects:
- kind: ServiceAccount
  name: "nlp-ms"
  namespace: nlp-ms
```

The Role and its RoleBinding are in the release namespace, so they reach no other namespace. The ClusterRole is bound cluster-wide, but each of its four rules names one object. What each rule serves:

| Rule | The server call it serves |
|------|---------------------------|
| Role: `jobs` (`batch`) `get`, `create`, `delete` | The knowledge ingestion Job: the `kubectl apply` of the Job (`get`, `create`), the status poll (`get`) and, when the wait times out or a status query fails, `kubectl delete job/<name> --wait=false` (`delete`) |
| Role: `pods` `get`, `list` | `kubectl get pods -l job-name=<name>` for the Job's pods (`list`), and `kubectl logs`, which reads the pod before its log (`get`) |
| Role: `pods/log` `get` | `kubectl logs`: the worker's result when the Job completes, and the log of a failed pod |
| ClusterRole: the CustomResourceDefinition `clusterpolicies.kyverno.io`, the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg` and the Deployment `kyverno-admission-controller` | The `version` tool's Kyverno check. Without the CRD rule it reports the Kyverno status as not known (`kyverno.error` ends `(FORBIDDEN)`, see [Kyverno Not Installed, or Not Known](../tools/version.md#kyverno-not-installed-or-not-known)), not as not installed. Without the Deployment or the webhook rule it reports the status as not known in the same way (`kyverno.error` names the Deployment or the webhook configuration and ends `(FORBIDDEN)`), not as installed but not ready |
| ClusterRole: the Namespace `kube-system` | The telemetry client's anonymous cluster id, only with `NLP_MS_TELEMETRY` on. Without it the id is random for each process |

The Deployment rule sits in the ClusterRole, and so is bound cluster-wide, because the `kyverno` namespace is not one this chart owns; it names one Deployment, but it lets the account read a Deployment of that name in any namespace. The `version` tool's Kubernetes connection check (`kubectl version`) and the discovery requests that every `kubectl` command makes need no rule: the API server's built-in `system:discovery` ClusterRole, bound to every authenticated account, grants them. A cluster whose administrator removed that binding needs it back for this account, or the opt-in below.

The Role covers the namespace the server creates its Jobs in, `KNOWLEDGE_INGESTION_NAMESPACE`, which the chart sets to the release namespace. An `extraEnv` entry that sets it elsewhere puts the Jobs where the Role does not reach: give the account the same Job and pod rules in that namespace with a Role and RoleBinding of your own, or use the opt-in below.

### What is not granted

With the default values no rendered rule names `secrets`, `configmaps`, `serviceaccounts` (so none grants `serviceaccounts/token`), `pods/exec`, `pods/attach`, `pods/portforward`, `pods/ephemeralcontainers`, `roles`, `rolebindings`, `clusterroles`, `clusterrolebindings` or `nodes`; none grants the verbs `bind`, `escalate` or `impersonate`, or `list` or `watch` on `namespaces`; and no rule contains a `*`. A unit test pins all of that against the rendered chart (`tests/unit/helm/service-account-rbac.test.ts`), and an integration test (`tests/integration/tools/plugin.test.ts`) checks the refusals through the plugin on a cluster.

So by default, for an account whose only bindings are the chart's and the cluster's built-in ones, these fail with `Forbidden`:

- `kubectl_exec_command` of `get` for anything the rules above do not name, and of `delete` for anything but a Job. The tool itself runs only the commands `get` and `delete` (GitHub issue #670): it checks every argument, reads the command after kubectl's known global flags, and refuses any other word before it runs kubectl, with `Command '<command>' is not allowed`. So `scale`, `rollout`, `label`, `annotate`, `create token`, `exec`, `port-forward`, `proxy`, `cp`, `edit`, `config`, `run`, `attach`, `debug`, `apply`, `plugin`, `kuberc` and the rest are answered by the tool and not by the API server, whatever the account's role grants (a `wildcardClusterRole` account included). It also refuses a call whose command it cannot read as a plain word, such as kubectl's hidden completion command `__complete`, and compares the command letter for letter (`GET` is refused). It also takes only the flags the server's calls use (GitHub issue #707): `-n`/`--namespace`, and after the command `-o`/`--output` (`json`, `yaml`, `name`, `wide` or `jsonpath=<template>`), `-l`/`--selector`, `--field-selector`, `--ignore-not-found` and `--wait`. Every other flag is refused before kubectl runs, among them `--server`, `--kubeconfig`, `--token`, `--as` and the output formats that read their template from a file (`jsonpath-file`, `go-template-file`, `templatefile`, `custom-columns-file`), so a caller cannot make kubectl read a file of the plugin pod, connect elsewhere or use another identity through these arguments;
- `kubectl_apply` of anything but the knowledge ingestion Job in the release namespace (the Role limits the kind, the [admission policy](#job-creation-and-the-admission-policy) the Job's content), and any apply of an existing Job for which `kubectl apply` computes a patch: it computes one from the manifest, the last-applied configuration and the live Job, and the Role does not grant `patch` on `jobs`. In the recorded run, applying the same manifest again computed none and answered `unchanged`, and the same manifest with a label added computed one and was refused;
- `kubectl_get_resource_json` of any object the rules above do not name, Secrets included;
- `kubectl_logs` outside the release namespace. Its `args` take no flag but `--tail`, and neither it nor `kubectl_get_resource_json` takes a `resource` that starts with `-`.

What the rules do name keeps working through the plugin, whether or not the server makes the call: `get` of a Job by name, `get` and `list` of Pods and `get` of their logs in the release namespace, and the four named reads. The server makes none of the refused calls.

On the Kind cluster, as the account, a Secret read and a token request were refused with the API server's own message:

```text
$ kubectl get secret/some-secret -n nlp-ms -o json --as=system:serviceaccount:nlp-ms:nlp-ms
Error from server (Forbidden): secrets "some-secret" is forbidden: User "system:serviceaccount:nlp-ms:nlp-ms" cannot get resource "secrets" in API group "" in the namespace "nlp-ms"
$ kubectl create token nlp-ms -n nlp-ms --as=system:serviceaccount:nlp-ms:nlp-ms
error: failed to create token: serviceaccounts "nlp-ms" is forbidden: User "system:serviceaccount:nlp-ms:nlp-ms" cannot create resource "serviceaccounts/token" in API group "" in the namespace "nlp-ms"
```

`kubectl exec`, `kubectl label pod`, `kubectl delete pod`, `kubectl logs` of a pod in `kube-system` and `kubectl apply` of a ConfigMap were refused the same way (`cannot create resource "pods/exec"`, `cannot patch resource "pods"`, `cannot delete resource "pods"`, `cannot get resource "pods"` and `cannot get resource "configmaps"`). `scale`, `rollout` and `annotate` were not run.

In the recorded run a re-apply of the same manifest computed no patch and was accepted, and an apply that computed one was refused. The Job was a small suspended one (`spec.suspend: true`, image `registry.k8s.io/pause:3.10`), its manifest on stdin; the second apply sent the same manifest and the third a copy with one label added. The error is shown by its first and its last line; the lines between them, the patch and the object it was sent to, are cut:

```text
$ kubectl apply -f - -n nlp-ms --as=system:serviceaccount:nlp-ms:nlp-ms
job.batch/smoke-642-job created
$ kubectl apply -f - -n nlp-ms --as=system:serviceaccount:nlp-ms:nlp-ms
job.batch/smoke-642-job unchanged
$ kubectl apply -f - -n nlp-ms --as=system:serviceaccount:nlp-ms:nlp-ms
Error from server (Forbidden): error when applying patch:
...
for: "STDIN": error when patching "STDIN": jobs.batch "smoke-642-job" is forbidden: User "system:serviceaccount:nlp-ms:nlp-ms" cannot patch resource "jobs" in API group "batch" in the namespace "nlp-ms"
```

### Keeping the wide role

`serviceAccount.wildcardClusterRole=true` renders what the chart granted before issue #642, and no Role or RoleBinding, because the wildcard covers them, and no [admission policy](#job-creation-and-the-admission-policy):

```bash
helm template nlp-ms charts --namespace nlp-ms --set serviceAccount.wildcardClusterRole=true --show-only templates/clusterrole.yaml --show-only templates/clusterrolebinding.yaml
```

The `rules` of the ClusterRole in that output (the comments cut):

```yaml
rules:
- apiGroups: ["*"]
  resources: ["*"]
  verbs: ["get", "list", "watch"]
- apiGroups: ["*"]
  resources: ["*"]
  verbs: ["create", "update", "patch", "delete"]
- nonResourceURLs: ["*"]
  verbs: ["get"]
```

Whoever holds the plugin's server token (see [Plugin authentication](#plugin-authentication); with `plugins.agentic-tools.auth.enabled=false`, every client that can reach the plugin's Service), and anything that runs in the plugin pod, can then read any Secret, mint a token for any ServiceAccount, `exec` into any pod and change any object in the cluster. Through the plugin's tools such a client can read any Secret (`kubectl_get_resource_json`), create or update any object (`kubectl_apply`) and delete it (`kubectl_exec_command`). `kubectl_exec_command` refuses `exec` and `create token` (GitHub issue #670) and every flag that would print a file of the plugin pod or select another identity (GitHub issue #707), but `kubectl_apply` can run a pod as this account with a command of the caller's choosing, and that pod can do all that the account can. Set the value only to keep a use that the narrow rules refuse and the plugin's tools still run: `get` or `delete` of any kind in any namespace, cluster-scoped kinds included (`kubectl_exec_command`; the narrow rules grant only a few of those), `get` of any object (`kubectl_get_resource_json`), `kubectl_apply` of other manifests and logs outside the release namespace (`kubectl_logs`). `scale` and `rollout` stay refused under this role too, as does every command but `get` and `delete`: `kubectl_exec_command` answers them itself, before it runs kubectl, whatever the role grants (see the first item of [What is not granted](#what-is-not-granted)). Prefer a Role of your own, below.

On the Kind cluster, applying this render over the default objects (the Role and RoleBinding, which it does not contain, were then deleted by name) made `kubectl auth can-i` answer `yes`, as the account, for `get secrets -n nlp-ms`, `list secrets --all-namespaces`, `create serviceaccounts --subresource=token -n nlp-ms`, `create pods --subresource=exec -n nlp-ms`, `delete pods -n kube-system`, `get nodes` and `get /metrics`. It still answered `no` for the verbs that the three rules do not list: `bind` and `escalate` on `clusterroles`, `impersonate` on `serviceaccounts` and `deletecollection` on `pods` in `nlp-ms`. `kubectl auth can-i '*' '*'` answered `no` too, because the ClusterRole names its verbs and has no `*` verb, so it is not a check for this role.

The value must be a boolean. Unset or `null` is `false`; anything else that is not `true` or `false` fails the render, because Helm reads the string `"false"` that `--set-string` gives as true:

```text
$ helm template nlp-ms charts --set-string serviceAccount.wildcardClusterRole=true
serviceAccount.wildcardClusterRole is "true", but it must be true or false (--set-string gives a string: use --set). Leave it unset or false for the narrow default, or set it to true for the wildcard ClusterRole the chart granted before GitHub issue #642.
```

(Helm prefixes it with `Error: execution error at (nlp-ms/templates/...): `.)

### Job creation and the admission policy

The default Role lets the account create Jobs, because the server creates the knowledge ingestion Job through the plugin, and RBAC cannot limit what a Job's pod holds. Without a further check, a caller of the plugin's `kubectl_apply` (the server token's holder, or with authentication off any client that can reach the plugin's Service), or code injected into the plugin pod, could run a pod as any ServiceAccount of the release namespace, mount any Secret or ConfigMap there and read it back with `get` on `pods/log`, and, unless the namespace enforces a Pod Security Standard, run a privileged pod. What that reaches depends on the permissions and credentials available in the release namespace: a ServiceAccount there whose own permissions extend cluster-wide, or a Secret that holds such credentials, would carry them out of the namespace. Code that runs in the plugin pod holds the account's token whatever the tools refuse, so the boundary is what the cluster enforces on the account, not the tool code. So the chart also renders a `ValidatingAdmissionPolicy` and its binding, named `<release full name>.<release namespace>.ingest-job-shape`, that refuse every Job this account creates or updates, in any namespace, unless it is the ingestion Job (GitHub issue #659). Jobs of other identities (yours, the CronJob controller's, another ServiceAccount's) are not touched.

```text
$ kubectl get validatingadmissionpolicy,validatingadmissionpolicybinding
NAME                                                                                    VALIDATIONS   PARAMKIND   AGE
validatingadmissionpolicy.admissionregistration.k8s.io/nlp-ms.nlp-ms.ingest-job-shape   27            <unset>     2m35s

NAME                                                                                           POLICYNAME                       PARAMREF   AGE
validatingadmissionpolicybinding.admissionregistration.k8s.io/nlp-ms.nlp-ms.ingest-job-shape   nlp-ms.nlp-ms.ingest-job-shape   <unset>    2m35s
```

The policy is an allowlist of what the server puts in the Job: the namespace, a `kb-ingest-` name, the image, pull policy and command, the chart's ServiceAccount with no token mounted, the env entries by name, order, value and Secret key (the plugins configuration, with the variable the worker reads its token from, and the reference to the [worker token](#plugin-authentication) included), the corporate CA volume if one is configured (no other volume), the pod and container security contexts, the names of the resources (not their quantities) and the pod labels. A field, env entry, volume, label or annotation on the pod that the ingestion Job does not have and Kubernetes does not add itself is refused. The policy admits any literal as the URI, content and metadata. The Job reads `AI_PROVIDER_KEY` and `GENERATIVE_AI_PROVIDER_KEY` from the Secret and key the server reads them from, and the policy refuses anything else there (GitHub issue #711). A key the server does not read from a Secret (a literal `value` in `extraEnv`, for one) is in the Job as the server's own literal value: it may be any text too, unless Kubernetes would copy a Secret's value into it. The policy reads the value as Kubernetes does, from left to right, and refuses it only for a reference `$(NAME)` to an entry before it in the env that is itself a reference to a Secret. The server writes such a key into the Job as it is (it escapes `$` only in the URI, content and metadata), so Kubernetes still rewrites a key that holds `$$` or a `$(NAME)` it can resolve, and the worker gets the changed value. So `$$(NAME)`, which is escaped, is admitted and `$$$(NAME)` is not; a reference to any other name is admitted (a reference runs to the first `)`, so `$(x$(NAME)` names `x$(NAME`), and so is an unclosed `$(`. Checking a key costs in proportion to its length, so one of several hundred thousand characters can be refused; Linux starts no container with an env entry over 128 KiB in any case. The values come from the server Deployment the chart renders, `extraEnv` included. On a Kind cluster (Kubernetes 1.36), dry runs as the account of the manifest of a real ingest (`good.json`), of a copy that runs as `default` (`other-account.json`) and of one that mounts the chart's Secret (`mounts-secret.json`) answered:

```text
$ kubectl create --dry-run=server -f good.json --as=system:serviceaccount:nlp-ms:nlp-ms
job.batch/kb-ingest-docs-example created (server dry run)
$ kubectl create --dry-run=server -f other-account.json --as=system:serviceaccount:nlp-ms:nlp-ms
The jobs "kb-ingest-docs-example" is invalid: : ValidatingAdmissionPolicy 'nlp-ms.nlp-ms.ingest-job-shape' with binding 'nlp-ms.nlp-ms.ingest-job-shape' denied request: only the ingestion Job: the ServiceAccount differs
$ kubectl create --dry-run=server -f mounts-secret.json --as=system:serviceaccount:nlp-ms:nlp-ms
The jobs "kb-ingest-docs-example" is invalid: : ValidatingAdmissionPolicy 'nlp-ms.nlp-ms.ingest-job-shape' with binding 'nlp-ms.nlp-ms.ingest-job-shape' denied request: only the ingestion Job: the volumes differ
$ kubectl create --dry-run=server -f other-account.json
job.batch/kb-ingest-docs-example created (server dry run)
```

**What it does not protect.** The holder of the account can still create the ingestion Job itself, with content of its own choosing that reaches the knowledge base without the server's URI and size checks, can create such Jobs without limit, and can delete Jobs. The pods, logs and named objects the Role lets the account read stay readable, and `get pods` returns every literal env value of the namespace's pods, an `extraEnv` or `plugins.<name>.env` entry you give as `value` among them (the chart reads an external `REDIS_URL` and custom LLM headers from Secrets: see [Credentials in Pod Environment Variables](#credentials-in-pod-environment-variables), GitHub issue #717). The ingestion Job carries an AI provider key you gave as a literal `extraEnv` value as a literal too, readable by whoever can get Jobs or Pods in the namespace: give it with `valueFrom` (GitHub issue #711). And the policy says nothing about other ways into the release, so still run it in a namespace of its own that enforces the `restricted` Pod Security Standard (label it `pod-security.kubernetes.io/enforce=restricted`; what is known of the chart's pods under that profile is in [What each pod runs as](#what-each-pod-runs-as)).

**Which identity it covers.** The policy matches the requester's user name, `system:serviceaccount:<release namespace>:<account name>`. So it holds wherever this account's token is used, outside the plugin pod too (a copy taken by code that runs in the pod, for one), and it does not check a request made under another identity: for a Job that identity creates, only its own rights and other admission controls apply. The plugin's kubectl tools give a caller no flag that selects another identity (GitHub issue #707): `kubectl_exec_command` takes only the flags listed under [What is not granted](#what-is-not-granted), `kubectl_logs` takes no flag but `--tail`, neither it nor `kubectl_get_resource_json` takes a `resource` that starts with `-`, and `kubectl_apply` takes a manifest and a namespace and no flag.

**Kubernetes 1.30 or later.** `ValidatingAdmissionPolicy` is generally available from 1.30. The installer needs permission to create both cluster-scoped objects. On an older cluster the install fails rather than leaving the restriction out:

```text
$ helm template nlp-ms charts --namespace nlp-ms --kube-version 1.29.0
Error: execution error at (nlp-ms/templates/job-admission-policy.yaml:14:7): This cluster is Kubernetes v1.29.0. The chart restricts the Jobs of its ServiceAccount with a ValidatingAdmissionPolicy, which needs Kubernetes 1.30 or later. Upgrade the cluster, or set serviceAccount.jobAdmissionPolicy.enabled=false to install without the restriction (GitHub issue #659; see "Kubernetes RBAC" in docs/ai-engine/setup/deployment.md).
```

**Check that it is enforced.** The render checks only the cluster's version. On an API server with the `ValidatingAdmissionPolicy` admission plugin disabled the two objects are stored and nothing enforces them, and the install does not say so. After an install, ask the API server, as the account, for a dry run of a Job it has to refuse (it creates nothing; you need permission to impersonate the ServiceAccount):

```text
$ kubectl create job policy-check --image=busybox -n nlp-ms --dry-run=server --as=system:serviceaccount:nlp-ms:nlp-ms -- true
error: failed to create job: jobs.batch "policy-check" is forbidden: ValidatingAdmissionPolicy 'nlp-ms.nlp-ms.ingest-job-shape' with binding 'nlp-ms.nlp-ms.ingest-job-shape' denied request: only the ingestion Job: the name does not start with kb-ingest-
```

An answer of `job.batch/policy-check created (server dry run)` means the account is not restricted.

**Turning it off.** `serviceAccount.jobAdmissionPolicy.enabled=false` (`nlp-ms.serviceAccount.jobAdmissionPolicy.enabled=false` in the umbrella chart `nlp-ms-stack`) installs without the policy, and the reach described above is back. It must be a boolean; unset or `null` is `true`. The chart renders no policy with `serviceAccount.create=true` and `serviceAccount.wildcardClusterRole=true`, because that account can read every Secret and delete the policy.

**Where it can get in the way.**

- A variable the policy has to state must be a literal without `$(...)` or `$$`: among them `AWS_REGION`, the `EMBEDDINGS_*` settings and the `KNOWLEDGE_INGESTION_*` variables that shape the Job (not `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS`, and not the keys). The render fails and names it (it fails too if `extraEnv` blanks `KNOWLEDGE_INGESTION_SECRET_NAME` while the worker has a token key, because the server could then build no Job):

  ```text
  $ helm template nlp-ms charts --namespace nlp-ms --set-json 'extraEnv=[{"name":"AWS_REGION","valueFrom":{"fieldRef":{"fieldPath":"metadata.name"}}}]'
  Error: execution error at (nlp-ms/templates/job-admission-policy.yaml:29:4): AWS_REGION is set through valueFrom (extraEnv), so the chart cannot state the Job to admit from the plugin's ServiceAccount. Set a literal value, or set serviceAccount.jobAdmissionPolicy.enabled=false (GitHub issue #659).
  ```

- The policy knows only what the chart sets. A variable added to the server pod some other way (`kubectl set env`, a mutating webhook that injects `AWS_REGION` or an embeddings setting) goes into the Job and gets it refused.
- A mutating webhook or controller that edits Jobs (Kyverno autogen, Kueue, sidecar injectors) can get the ingestion Job refused.
- During an upgrade that changes a value the Job holds (the image tag, for one), a server pod of the old release can have its Job refused until the rollout ends. Send the ingest again. The same holds for the upgrade from a release that wrote the AI provider key into the Job as a value (GitHub issue #711), and a server image older than the chart has every such Job refused: upgrade the two together.
- The policy takes a few seconds to take effect after it is applied.
- With `serviceAccount.create=false` the policy applies to the account you name, or to `default`. Every other Job that account creates is refused too: give the release an account of its own, or turn the policy off.
- A Job you used to apply through the plugin under a RoleBinding of your own is now refused.

### Adding a few permissions

A Role and RoleBinding of your own, bound to the chart's ServiceAccount, give a use of the plugin's kubectl tools what it needs and no more. Give them names other than the chart's own (the chart names its Role, RoleBinding, ClusterRole and ClusterRoleBinding after the release, `nlp-ms` here), so that `helm upgrade` leaves them alone. Do not give the account `create` on `pods`, `cronjobs` or any other workload (`deployments`, `statefulsets`, `daemonsets`, `replicasets`, `replicationcontrollers`, or a custom resource whose controller starts pods), or `patch` or `update` on one: that gets round the [admission policy](#job-creation-and-the-admission-policy), which checks only the Jobs this account itself creates or updates, so a pod made any of those ways can use any ServiceAccount or Secret of the namespace. This pair lets the plugin read Deployments in the release namespace. It was applied to a Kind cluster exactly as it stands here:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: nlp-ms-plugin-read-deployments
  namespace: nlp-ms
rules:
- apiGroups: ["apps"]
  resources: ["deployments"]
  verbs: ["get", "list"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: nlp-ms-plugin-read-deployments
  namespace: nlp-ms
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: nlp-ms-plugin-read-deployments
subjects:
- kind: ServiceAccount
  name: nlp-ms
  namespace: nlp-ms
```

`kubectl apply -f` of that block printed:

```text
role.rbac.authorization.k8s.io/nlp-ms-plugin-read-deployments created
rolebinding.rbac.authorization.k8s.io/nlp-ms-plugin-read-deployments created
```

`kubectl auth can-i`, as the account, answered:

| Asked | Before the apply | After the apply |
|-------|------------------|-----------------|
| `get deployments.apps -n nlp-ms` | no | yes |
| `list deployments.apps -n nlp-ms` | no | yes |

After the apply, `delete` and `create` on `deployments.apps` in `nlp-ms`, `get deployments.apps` in `kube-system` (the Role is namespaced) and `get secrets` in `nlp-ms` still answered `no`. After the Role and the RoleBinding were deleted by name, `get deployments.apps -n nlp-ms` answered `no` again.

The account is `serviceAccount.name`, or the release's full name when that is empty (`nlp-ms` for a release named `nlp-ms`).

### Your own ServiceAccount

With `serviceAccount.create=false` the chart still renders the [admission policy](#job-creation-and-the-admission-policy) for the account the plugin runs as, but no ServiceAccount, Role, RoleBinding, ClusterRole or ClusterRoleBinding for the plugin's account, whatever `serviceAccount.wildcardClusterRole` is (rendered with and without it: the only ServiceAccount left is the Qdrant subchart's own). The plugin runs as `serviceAccount.name`, or as the namespace's `default` account when that is empty, and you grant its rules yourself: the same four objects as above, with your account as the subject. `helm template nlp-ms charts --namespace nlp-ms --set serviceAccount.name=byo-sa` renders them with `byo-sa` as the subject of both bindings, so you can apply the Role, RoleBinding, ClusterRole and ClusterRoleBinding from that render and install the release with `serviceAccount.create=false`. Give your account no `create` on `pods`, `cronjobs` or any other workload, and no `patch` or `update` on one: the [admission policy](#job-creation-and-the-admission-policy) checks only the Jobs the account itself creates or updates, so those rules get round it.

### Upgrading and rolling back

`helm upgrade` also adds the [admission policy](#job-creation-and-the-admission-policy) and its binding (with `--reuse-values` too, where the missing key reads as `true`), so it needs Kubernetes 1.30 or later or `serviceAccount.jobAdmissionPolicy.enabled=false`. `helm rollback` to a release without them removes them.

`helm upgrade` narrows the existing ClusterRole in place (it keeps its name) and adds the Role and RoleBinding. The API server reads RBAC live, so no pod restarts and an ingest that is running keeps its pod. An upgrade narrows the role whichever way you run it, unless you set `serviceAccount.wildcardClusterRole` to `true` yourself:

- `helm upgrade --reuse-values` of a release installed directly keeps the values of the release you upgrade from, which have no such key, and a missing key reads as `false`.
- `--reset-then-reuse-values` starts from the chart's new default, `false`, and the values you gave the old release do not set the key either. It is the flag that gets you a chart's other new defaults (see [Upgrading](#upgrading)); here it narrows the role too.
- A release of the umbrella chart `nlp-ms-stack` is narrowed the same way: Helm gives the subchart its new defaults for every key the reused values lack.

To keep the old behaviour, pass `--set serviceAccount.wildcardClusterRole=true` on the same command, or set `wildcardClusterRole: true` under `serviceAccount:` in the values file you pass. For the umbrella chart the key is `nlp-ms.serviceAccount.wildcardClusterRole`: rendered from a copy of the umbrella chart, `--set nlp-ms.serviceAccount.wildcardClusterRole=true` renders the wildcard ClusterRole and the same key without the `nlp-ms.` prefix changes nothing (not run as an upgrade).

To roll back, set the value to `true` or run `helm rollback`. Helm removes an object that the new revision no longer renders, so the Role and RoleBinding go and the ClusterRole is wide again; that is Helm's behaviour, and no `helm upgrade` or `helm rollback` was run for this page. What was run is `kubectl apply` of the rendered objects, which does not prune. On the Kind cluster, applying the wildcard render over the default objects changed the ClusterRole in place (`clusterrole.rbac.authorization.k8s.io/nlp-ms configured`: its four rules were replaced by the three wildcard rules, with no delete and re-create), and the Role and RoleBinding stayed until they were deleted by name. Applying the default render over that state created the Role and RoleBinding again (`created`) and put the four rules back.

### Checking what the account holds

```bash
kubectl auth can-i --list --as=system:serviceaccount:nlp-ms:nlp-ms --namespace nlp-ms
```

**What was run.** On a throwaway Kind cluster (kind v0.31.0, node image `kindest/node:v1.35.0`, `kubectl` v1.36.1), the chart's ServiceAccount, Role, RoleBinding, ClusterRole and ClusterRoleBinding, rendered with the default values by `helm template nlp-ms charts --namespace nlp-ms`, were applied with `kubectl apply -n nlp-ms`. The checks in this section were then run by the cluster administrator with `--as=system:serviceaccount:nlp-ms:nlp-ms`, which makes the API server authorise each request as the plugin's account. That is impersonation, not the plugin pod's own token: the cluster had no plugin pod. Applying and deleting objects, and reading the cluster's own ClusterRoles, were done as the administrator without `--as`.

The output of the command above, with its 20 non-resource URL rows (they come between the `pods` row and the `namespaces` row) left out of the block:

```text
Resources                                                      Non-Resource URLs                      Resource Names                              Verbs
selfsubjectreviews.authentication.k8s.io                       []                                     []                                          [create]
selfsubjectaccessreviews.authorization.k8s.io                  []                                     []                                          [create]
selfsubjectrulesreviews.authorization.k8s.io                   []                                     []                                          [create]
jobs.batch                                                     []                                     []                                          [get create delete]
pods                                                           []                                     []                                          [get list]
namespaces                                                     []                                     [kube-system]                               [get]
pods/log                                                       []                                     []                                          [get]
validatingwebhookconfigurations.admissionregistration.k8s.io   []                                     [kyverno-resource-validating-webhook-cfg]   [get]
customresourcedefinitions.apiextensions.k8s.io                 []                                     [clusterpolicies.kyverno.io]                [get]
deployments.apps                                               []                                     [kyverno-admission-controller]              [get]
```

The list shows the three rules of the Role (`jobs`, `pods` and `pods/log`) and the four named reads of the ClusterRole, and no row names `secrets`; that holds for the 20 rows left out too.

The three rows with the verb `create`, on `selfsubjectreviews`, `selfsubjectaccessreviews` and `selfsubjectrulesreviews`, are not the chart's: the API server's `system:basic-user` ClusterRole gives them to every authenticated account. Nor are the 20 non-resource URL rows, all with the verb `[get]`, which the block leaves out because they are the API server's standard ones. They are `/api`, `/api/*`, `/apis`, `/apis/*`, `/openapi`, `/openapi/*`, `/healthz`, `/livez`, `/readyz`, `/version` and `/version/` (`system:discovery`); `/healthz`, `/livez`, `/readyz`, `/version` and `/version/` again (`system:public-info-viewer`, which is why the list shows each of those five twice); and `/.well-known/openid-configuration`, `/openid/v1/jwks` and each of the two with a trailing slash (`system:service-account-issuer-discovery`, bound to the group `system:serviceaccounts`). That attribution was read from the cluster's ClusterRoles and ClusterRoleBindings as the administrator.

A single question is `kubectl auth can-i VERB RESOURCE`, with `-n` for a namespace and the same `--as`; each printed `yes` and exited 0, or printed `no` and exited 1. For a cluster-scoped resource kubectl also writes a warning to stderr, for example `Warning: resource 'namespaces' is not namespace scoped`; the answer is the line on stdout. A subresource goes in `--subresource`: `kubectl auth can-i get pods/exec -n nlp-ms` reads `pods/exec` as a pod named `exec` and answered `yes` (the Role grants `get` on every pod of `nlp-ms`), whereas `kubectl auth can-i get pods --subresource=exec -n nlp-ms` asks about the `exec` subresource and answered `no`. The answers that matter to an operator, on the default install:

| Answer | `kubectl auth can-i` | Where |
|--------|----------------------|-------|
| yes | `create`, `get` and `delete` on `jobs.batch`; `get` and `list` on `pods`; `get` on `pods --subresource=log` | `nlp-ms` |
| yes | `get` on `namespace/kube-system`, on `customresourcedefinition/clusterpolicies.kyverno.io` and on `validatingwebhookconfiguration/kyverno-resource-validating-webhook-cfg` | cluster-wide |
| yes | `get` on `deployment.apps/kyverno-admission-controller` | `kyverno`, and `nlp-ms` too (the rule is bound cluster-wide) |
| yes | `get` on the non-resource URLs `/version`, `/api`, `/apis` and `/openapi/v2` | cluster-wide |
| no | `get` on `secrets` | `nlp-ms` and `kube-system` |
| no | `create` on `pods --subresource=exec`, on `pods --subresource=attach` and on `pods --subresource=portforward`; `get` on `pods --subresource=exec`; `update` on `pods --subresource=ephemeralcontainers`; `create` on `serviceaccounts --subresource=token` | `nlp-ms` |
| no | `get` on `configmaps`, `serviceaccounts` and `roles.rbac.authorization.k8s.io`, and on `deployments.apps` asked without a name (the one named Deployment in the third `yes` row is the exception); `create` on `rolebindings.rbac.authorization.k8s.io` | `nlp-ms` |
| no | on `jobs.batch`: `patch`, `update`, `list`, `watch` and `deletecollection`; on `pods`: `create`, `update`, `patch`, `watch` and `delete` | `nlp-ms` |
| no | `create` and `patch` on `jobs.batch` | `default` |
| no | `list` on `pods` (also with `--all-namespaces`) and `get` on `pods --subresource=log` | `kube-system` |
| no | `get` on `customresourcedefinition/foo.example.com`, on `validatingwebhookconfiguration/some-other-webhook` and on `deployment.apps/some-other-deployment` | cluster-wide, and `kyverno` for the Deployment |
| no | `get` on `namespace/nlp-ms`; `list` and `watch` on `namespaces`; `list` on `nodes` and on `customresourcedefinitions` | cluster-wide |
| no | `get` and `create` on `clusterrolebindings.rbac.authorization.k8s.io`; `get` and `update` on `clusterroles.rbac.authorization.k8s.io`; `bind` and `escalate` on `clusterroles`; `impersonate` on `serviceaccounts`; the verb `'*'` on the resource `'*'` | cluster-wide |

The server's twelve calls were also run, as the account, in the shapes the code issues (the command lines come from reading the code, not from a captured server run). In `nlp-ms` the Job `apply`, the status read, the two pod lists, `kubectl logs` of the Job's pod (its container wrote no log, so the output was empty and the exit status 0) and the cancel `delete job/<name> --ignore-not-found=true --wait=false` succeeded; the same `delete` in `default` answered `Forbidden`. `kubectl version --output=json` answered with the server's version, and `get namespace/kube-system` returned its name. Kyverno was not installed, so its three named reads answered `NotFound`, which is how the API server answers a permitted read of an object that does not exist; a name outside the rule, and `get namespace/default`, answered `Forbidden`.

**Not observed.** The run did not cover:

- the plugin pod and its `POST /execute`: no plugin pod existed, so no `kubectl_*` tool was called;
- a real `helm install`, `helm upgrade` or `helm rollback`, with `--reuse-values` or `--reset-then-reuse-values`: the objects were rendered with `helm template` and applied with `kubectl apply`;
- Kyverno installed: its three objects did not exist, so the reads answered `NotFound`, and the `version` tool was not run;
- the telemetry client itself (its read of the Namespace `kube-system` was run as a plain `kubectl` command);
- a cluster whose administrator removed the `system:discovery` binding: the account held it on this cluster;
- the reach through Job creation that the role alone leaves (see [Job creation and the admission policy](#job-creation-and-the-admission-policy)): no Job was made to mount a Secret in this run;
- the umbrella chart, and `serviceAccount.create=false`.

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

The migrate Job's pod, from `kind: Job` (the `env` block is cut; its last entry, `MIGRATE_DATABASE_WAIT_SECONDS`, is shown in [The migrate Job waits for the database](#the-migrate-job-waits-for-the-database-github-issue-662)):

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

The Job needs no writable volume: the ingest worker writes nothing, so the read-only root filesystem needs no `emptyDir` (that is read from the worker's code, not shown by an ingest run on a cluster: an ingest that fails with `EROFS` is a bug to report). The manifest adds no volume by default; the one volume it can add is the corporate CA bundle, a read-only `ConfigMap` mount, when `corporateCa.configMapName` is set. The Job's pod runs as the chart's ServiceAccount (`serviceAccountName`, so the account's `imagePullSecrets` apply) but mounts no token for it: the manifest sets `automountServiceAccountToken: false` on the pod, and the pod's setting wins over the account's, so there is no projected `kube-api-access-*` volume and no `/var/run/secrets/kubernetes.io/serviceaccount` directory, with the chart's own ServiceAccount (the default, `serviceAccount.create=true`) or an account of your own (`serviceAccount.create=false`). The ingest worker talks to the `agentic-tools` plugin over HTTP and never calls the Kubernetes API, so it does not need the token, and the chart's own ServiceAccount can create and delete Jobs and read pods and their logs in the release namespace (with `serviceAccount.wildcardClusterRole=true`, it is bound to a ClusterRole that can write any resource in the cluster: see [Kubernetes RBAC](#kubernetes-rbac)). There is no value to turn the mount back on (GitHub issue #618).

**The size limit and the plugin image.** Job mode accepts at most 131,043 bytes of content per ingest and refuses a larger request that passed the request's own validation and the character bounds with 400 `INVALID_CONTENT` (see [Job mode: a byte limit](../../knowledge-restful-api.md#job-mode-a-byte-limit)). The check on the Job's size in the cluster assumes that the `kubectl` that runs the apply, the one in the `agentic-tools` plugin image, is built with Go 1.22 or later (kubectl v1.30 or later). The images built from this repository pin kubectl v1.36.0. If you set `plugins.agentic-tools.image.repository` or `plugins.agentic-tools.image.tag` to another image, keep that requirement: with an older `kubectl`, a request can pass the check and then fail the apply with a 500 that names no cause. Which requests that can happen to, and what the caller sees, is explained in [Job mode: a byte limit](../../knowledge-restful-api.md#job-mode-a-byte-limit).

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

### The migrate Job waits for the database (GitHub issue #662)

The migrate Job (`<release>-audit-retention-migrate`) is a Helm `post-install,post-upgrade` hook that runs `src/db/migrate-cli.ts`, which applies the audit database's migrations. Helm starts a post-install hook as soon as the chart's resources exist and does not wait for the CNPG `Cluster` to be healthy, so on a fresh install the Job's pod can start while Postgres is still being created, and on a node that has to pull the 277 MB Postgres image that takes minutes. The CLI used to try the database once and exit 1. With `backoffLimit: 3` (a failed pod is retried after 10, 20 and 40 s) the Job was over about 70 s after it started, and `helm install` failed with `BackoffLimitExceeded` (the failure as Helm printed it is in [the troubleshooting entry](../../troubleshooting.md#the-migrate-hook-job-fails-with-backofflimitexceeded-or-a-helm-timeout-github-issue-662)).

Now the CLI runs `SELECT 1` against the database before it applies any migration. While that check fails with an error that means the database is not accepting connections yet, it waits and checks again, for at most `MIGRATE_DATABASE_WAIT_SECONDS` seconds: 240 by default, and `0` turns the wait off. The chart sets the variable on the migrate Job's pod:

```bash
helm template nlp-ms charts --show-only templates/audit-retention-cronjob.yaml | grep -A1 MIGRATE_DATABASE_WAIT_SECONDS
```

```yaml
        - name: MIGRATE_DATABASE_WAIT_SECONDS
          value: "240"
```

The one match is in the `kind: Job` document. The audit-retention CronJob shares the Job's `POSTGRES_*` variables but not this one, and it does not wait (see the end of this section).

- **What it waits through:** a refused, reset, timed-out or unreachable connection (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`), a host name that does not resolve yet (`ENOTFOUND`, `EAI_AGAIN`), the connection pool's connect timeout (3 s for each check), and the Postgres errors `57P03` (the database system is starting up) and `53300` (too many connections).
- **What fails at once:** any other error ends the pod with exit status 1 and no wait: an authentication error (`28P01`), a database or role that does not exist (`3D000`), a configuration error, and any error of a migration. The migrations themselves are never retried: only the check before them is repeated, so the command never runs a migration twice.
- **How often it checks:** the sleep between checks is 1, 2, 4 and 8 s, then 10 s each, and the last one is cut to the time left, so the command ends no later than the budget plus 6 s. One check takes at most 6 s: up to 3 s to connect, and up to 3 s to answer once connected. A server that accepts the connection and then does not answer is cut off after those 3 s, its connection is closed, and the check counts as "not up yet" with the code `ETIMEDOUT` (the error says "The database accepted the connection but did not answer SELECT 1 within 3 seconds"). That case was checked with a stand-in server in the unit tests and with the CLI against it, not on a cluster.
- **What it logs:** one `WARN` line on stderr for each wait, with the number of the check, the seconds waited so far, the budget and the error code. The fields are explained in [the troubleshooting entry](../../troubleshooting.md#the-migrate-hook-job-fails-with-backofflimitexceeded-or-a-helm-timeout-github-issue-662).

A run on a cold node, on the dev cluster (2026-12-13): the Postgres image was removed from the node first, so it was pulled again while the Job ran. The Job and the CNPG `Cluster` were created at 05:44:45 UTC. The Postgres pod pulled the 277 MB image in 1m0.9s and was Ready at 05:45:59, the migrate pod exited 0 at 05:46:01, and the Job reported `succeeded=1` with one pod and no failed pod. The pod's log, captured while the install ran:

```text
[2026-12-13T05:44:46.595Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":1,"waitedSeconds":1,"budgetSeconds":240}
[2026-12-13T05:44:47.598Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":2,"waitedSeconds":2,"budgetSeconds":240}
[2026-12-13T05:44:49.601Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":3,"waitedSeconds":4,"budgetSeconds":240}
[2026-12-13T05:44:53.603Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":4,"waitedSeconds":8,"budgetSeconds":240}
[2026-12-13T05:45:01.610Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":5,"waitedSeconds":16,"budgetSeconds":240}
[2026-12-13T05:45:11.618Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":6,"waitedSeconds":26,"budgetSeconds":240}
[2026-12-13T05:45:21.620Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":7,"waitedSeconds":36,"budgetSeconds":240}
[2026-12-13T05:45:31.629Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":8,"waitedSeconds":46,"budgetSeconds":240}
[2026-12-13T05:45:41.637Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":9,"waitedSeconds":56,"budgetSeconds":240}
[2026-12-13T05:45:51.645Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":10,"waitedSeconds":66,"budgetSeconds":240}
[2026-12-13T05:46:01.679Z] INFO [MigrateCLI] Migrations applied {"applied":[1,2,3,4]}
```

Helm deletes the Job once it succeeds (`hook-delete-policy: hook-succeeded`), so `kubectl logs` after a good install finds nothing. A log of a wait has to be read while the install runs, from a second terminal once the pod exists:

```bash
kubectl -n <namespace> logs -f -l job-name=<release>-audit-retention-migrate --tail=-1
```

(`--tail=-1` because with a selector `kubectl logs` shows only the last 10 lines of each pod by default.)

When the budget is used up the CLI exits 1 with one error that names the budget and the last error, and writes nothing to stdout. This is a run of the CLI with `MIGRATE_DATABASE_WAIT_SECONDS=2` against `127.0.0.1:1`, where nothing listens (a run on a workstation, not a pod; the stack trace is cut):

```text
[2026-12-13T05:00:32.533Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":1,"waitedSeconds":0,"budgetSeconds":2}
[2026-12-13T05:00:33.534Z] WARN [MigrateCLI] The database is not accepting connections yet; waiting to check again {"operation":"migrate","reason":"connect","code":"ECONNREFUSED","check":2,"waitedSeconds":1,"budgetSeconds":2}
Error: The database did not accept connections within 2 seconds (MIGRATE_DATABASE_WAIT_SECONDS); the last error was: connect ECONNREFUSED 127.0.0.1:1
```

The budget is the chart value `auditRetention.migrate.databaseWaitSeconds`:

| Key | Default | Allowed | What it sets |
|-----|---------|---------|--------------|
| `auditRetention.migrate.databaseWaitSeconds` | `240` | a whole number from 0 to 3600 | the seconds the migrate Job's pod waits for the database, set as `MIGRATE_DATABASE_WAIT_SECONDS` on that pod only. `0` turns the wait off: the CLI makes no check of its own and fails on its first error, as it did before #662 |

With `--set auditRetention.migrate.databaseWaitSeconds=600` the Job's `env` ends with:

```yaml
        - name: MIGRATE_DATABASE_WAIT_SECONDS
          value: "600"
```

A value that is not a whole number from 0 to 3600 fails the render and names the key, so `helm install` and `helm upgrade` create nothing (the CLI itself refuses such a value in its environment too, and exits 1 before it connects):

```text
$ helm template nlp-ms charts --set auditRetention.migrate.databaseWaitSeconds=abc
auditRetention.migrate.databaseWaitSeconds is "abc", but it must be a whole number from 0 to 3600 (the seconds the migrate hook Job waits for the database, set as MIGRATE_DATABASE_WAIT_SECONDS).
```

(Helm prefixes the message with `Error: execution error at (nlp-ms/templates/...): `.) The default, 240 s, is below Helm's default `--timeout` of 5 minutes, which also bounds a hook Job: Helm stops waiting for the hook when `--timeout` passes, whatever its pod is doing. A budget longer than the timeout cannot be used, so raise the two together, for example `--timeout 15m` with `auditRetention.migrate.databaseWaitSeconds=600`.

A host name that never resolves is waited through as well, so a mistyped `postgres.external.host` now takes up to the budget to fail, with `"code":"ENOTFOUND"` on every wait line. Set the value to `0` for the immediate failure when you want it.

What the wait does not cover:

- **The audit-retention CronJob does not wait.** It also applies the migrations (`src/jobs/audit-retention-worker.ts`), runs daily with `backoffLimit: 1`, and so runs long after the database exists. Only the migrate Job gets the variable.
- **A database that never comes up** still fails the install, later than before. The Job's first pod ends at the budget (240 s) with the error above, and Helm's 300 s timeout then fires while the second pod, which the Job starts after its 10 s back-off, is still waiting. Helm reports a timeout, not `BackoffLimitExceeded`, and the cause is in the first pod's log (the wait lines and the last error), not in Helm's message. `backoffLimit: 3` stays, because a pod can still die for a reason the wait does not cover (an eviction, a node drain, an out-of-memory kill).
- **Helm still does not wait for the CNPG `Cluster`.** Nothing in the chart or in `scripts/deploy-dev-complete.sh` holds the hook back: the wait is in the CLI.

### Upgrading

- **The `agentic-tools` plugin needs two tokens (GitHub issue #619, a breaking change).** An upgraded release's plugin does not start until its Secret holds `plugin-server-token` and `plugin-worker-token`, and `helm upgrade --reuse-values` keeps the old release's values, which hold no token. A release that supplies any `secrets.*` value (for example `secrets.auth.token`) fails the render until both token values are passed again. Follow [Install and upgrade, in this order](#install-and-upgrade-in-this-order), or set `plugins.agentic-tools.auth.enabled=false` to keep the open plugin. Upgrade the chart and its images together: an older server image reads only four fields of a plugin's config, so it drops `tokenEnvVar`, sends no token and is answered with 401 by the new plugin.
- **A new chart with an older image works.** The chart mounts an `emptyDir` over every path the server writes, so the image's root-owned `/app/sessions` does not matter, and a pod that runs as UID `10001` in an image that has no such user starts.
- **The image outside the chart.** It now runs as UID `10001`. Run with a host directory mounted at `/app/sessions` (or `/app/tmp`, `/app/eval`), that directory must be writable by UID `10001`, or the server exits at startup with `FATAL: Session directory is not writable`.
- **`helm upgrade --reuse-values` of a release of this chart installed directly keeps the values of the release you upgrade from**, so none of the keys above exist: the pods render with no security context from them and no new resources, and the emptyDirs have no size limit. Redis keeps its old requests and limits, which the template renders itself when `cache.resources` is absent. The server still gets its `emptyDir` mounts, which do not depend on a key. The migrate Job's wait has a fallback for the same reason: a release installed before #662 has no `auditRetention.migrate` in its stored values, so the template uses 240 for `auditRetention.migrate.databaseWaitSeconds` and the upgrade is not refused (rendered with the key set to `null`, which removes it: the Job's `env` has `MIGRATE_DATABASE_WAIT_SECONDS` set to `"240"`; not run as an upgrade). `helm get values` does not show the 240, because it is the chart's default and not a value the release holds; see [The migrate Job waits for the database](#the-migrate-job-waits-for-the-database-github-issue-662). Use `--reset-then-reuse-values`, or pass your values file again. A release of `main` that stores `plugins.agentic-tools.env: {}` or `envFrom: {}` is refused by an upgrade with `--reuse-values` until `--set-json 'plugins.agentic-tools.env=[]'` or `env: []` in a values file (the same for `envFrom`) is passed; `--reset-then-reuse-values` and a plain `helm upgrade` with no values flag were refused too, and replacing a stored non-empty map makes Helm print it on stderr: see "`env` and `envFrom` must be lists" in [Plugin authentication](#plugin-authentication). A release of the umbrella chart `nlp-ms-stack`, which has this chart as a subchart (`npm run dev:deploy` upgrades it with `--reuse-values`), is different: Helm gives the subchart its new defaults for every key the reused values lack, so the new contexts, resources and size limits apply there (rendered with the old `nlp-ms` values under `nlp-ms:`; not run as an upgrade).
- **The ingest Job follows the values the server was rendered with.** It gets its context and resources from the server's environment (see [The knowledge ingestion Job](#the-knowledge-ingestion-job)). A release upgraded with `--reuse-values` keeps the old release's values and does not get the new chart's defaults for a key the old chart lacked, so what its Jobs get depends on the chart it came from (the first two cases rendered with those keys set to `null`, not run as an upgrade): (1) from a release before the contexts of #425, which has no `podSecurityContext` or `securityContext`, the server gets none of the three variables and its Jobs stay as they were; (2) from a release of #425 up to this change, the server gets the two context variables from the reused values and no resources variable, because that release has no `knowledge.ingestionJob`, so its Jobs now get the two contexts its other pods have and still no requests or limits; (3) with `--reset-then-reuse-values`, or with your values file passed again, the new defaults apply, the Job's resources included. The server reads the variables, so the image must be from this change as well: an older image ignores them. The umbrella chart `nlp-ms-stack` case above applies here too.
- **Qdrant on storage that does not apply `fsGroup`** (see "Qdrant and its volumes") cannot start on a fresh volume, and an existing volume keeps working: the chart no longer runs the root init container that chowned it. Set `qdrant.updateVolumeFsOwnership=true` there if the storage lets root change ownership, and otherwise have the volume provided owned by `1000:3000` (see "Qdrant and its volumes"). A volume an earlier release already chowned stays owned by `1000:3000`, so an upgrade keeps working on any storage.
- **A plugin image that cannot run with every capability dropped** (it starts as root and drops privileges, or needs a capability) fails to start after the upgrade: add what it needs to that plugin's `securityContext`, as above.
- **A Cluster Autoscaler** with its default `--skip-nodes-with-local-storage=true` keeps a node that runs a pod with an `emptyDir`. Before this change the server pod had none. The chart annotates the server pod with `cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes` naming its four volumes, so the node can go. The KB-sync Job pods are not annotated: an eviction of a running hook Job would fail the release.

### Not covered

The pods of the Qdrant subchart are not rendered from these values, nor by the chart's own templates: they are the subchart's. Its `helm test` Pod, `<release>-qdrant-test-db-interaction`, which only `helm test` creates, has no `securityContext` and runs as root (the subchart exposes only its image and resources); its StatefulSet's two `emptyDir`s, `qdrant-snapshots` (while `qdrant.snapshotPersistence.enabled` is false, the default) and `qdrant-init`, have no size limit; and its `qdrant` container has no `ephemeral-storage` request or limit. These three are GitHub issue #612.

The knowledge ingestion Job mounts no ServiceAccount token (`automountServiceAccountToken: false` on its pod, GitHub issue #618), so code that runs in it cannot use the Kubernetes API as the chart's ServiceAccount, which with the default `serviceAccount.create=true` can create and delete Jobs and read pods and their logs in the release namespace (with `serviceAccount.wildcardClusterRole=true` it is bound to a ClusterRole that can write any resource in the cluster: see [Kubernetes RBAC](#kubernetes-rbac)). That alone did not contain a compromised worker: the Job still reached the `agentic-tools` plugin, whose `POST /execute` ran any tool, `kubectl_apply` included, for any caller that could reach its Service, with no authentication and no NetworkPolicy, and the plugin's pod runs as that same ServiceAccount (GitHub issue #619). Since #619 the plugin refuses a call without a token, the Job pod holds only the worker token, which cannot run any `kubectl_*` tool, and a NetworkPolicy limits who can connect (see [Plugin authentication](#plugin-authentication)). What is left: the worker token can still write and delete the knowledge base's data through its seven tools (and no other collection's, GitHub issue #644), the plugin's pod still runs as that ServiceAccount (by default the cluster admits from that account no Job but the ingestion Job, see [Kubernetes RBAC](#kubernetes-rbac)), and a cluster whose network plugin does not enforce NetworkPolicy gets the token only (see "The agentic-tools plugin trust model" in `SECURITY.md`).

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
  -f <(printf 'secrets:\n  anthropic:\n    apiKey: "%s"\n  openai:\n    apiKey: "%s"\n  auth:\n    token: "%s"\n  pluginServerToken:\n    token: "%s"\n  pluginWorkerToken:\n    token: "%s"\n' \
    "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY" "$NLP_MS_AUTH_TOKEN" "$PLUGIN_SERVER_TOKEN" "$PLUGIN_WORKER_TOKEN") \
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
