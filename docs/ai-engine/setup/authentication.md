---
sidebar_position: 3
---

# Authentication

**Control access to your nlp-ms Engine with a shared static token.**

## Overview

**What it does**: Authenticates users before they can access any nlp-ms tools, via a shared Bearer token (`NLP_MS_AUTH_TOKEN`).

**Use when**: You're deploying the AI Engine and need to understand how authentication works or configure it for your team.

## Static Token

`NLP_MS_AUTH_TOKEN` is required in the Kubernetes secret referenced by the Helm chart. All users sharing this token get anonymous identity — there's no individual user tracking.

**Option A — via Helm values** (chart creates the secret):

```yaml
secrets:
  auth:
    token: "your-shared-token"
```

**Option B — create the secret yourself:**

```bash
printf %s "$NLP_MS_AUTH_TOKEN" | kubectl create secret generic nlp-ms-secrets \
  --from-file=auth-token=/dev/stdin \
  -n nlp-ms
```

The token comes in on standard input. `--from-literal=auth-token="$NLP_MS_AUTH_TOKEN"` would put it in `kubectl`'s arguments, which other users on the same host can read with `ps` while it runs. Do the same for the Helm values in Option A: pass them with `-f <(printf ...)`, not `--set secrets.auth.token=...` (see [Step 2 of the deployment guide](deployment.md#step-2-install-the-server)).

**The plugin needs two more tokens (GitHub issue #619).** `NLP_MS_AUTH_TOKEN` is what clients present to the server. The built-in `agentic-tools` plugin has its own two, `plugin-server-token` and `plugin-worker-token`, in the same Secret. With Option A the chart creates that Secret, and `secrets.auth.token` alone now fails the render: also set `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token`, two different values. With Option B, add both keys to the Secret before the install, or the plugin pod does not start. See [Plugin authentication](deployment.md#plugin-authentication). The plugin's tokens travel over plain HTTP inside the cluster: see [The token travels as plaintext HTTP](deployment.md#the-token-travels-as-plaintext-http).

See [MCP Client Setup](/docs/mcp) for client configuration.

## See Also

- **[Deployment Guide](deployment.md)** — Install the AI Engine
- **[MCP Client Setup](/docs/mcp)** — Connect your MCP client with the static token
