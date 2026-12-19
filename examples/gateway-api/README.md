# Gateway API Examples

> **📖 For complete deployment guide, see [Gateway API Deployment Guide](../../docs/ai-engine/setup/gateway-api.md)**

**This directory serves as a quick reference for users cloning the repository. All detailed examples, troubleshooting, and step-by-step guides are maintained in the documentation.**

## Quick Links

**Comprehensive Documentation:**
- **[Gateway API Deployment Guide](../../docs/ai-engine/setup/gateway-api.md)** - Complete guide with embedded YAML examples, troubleshooting, and best practices
- **[Deployment Guide](../../docs/ai-engine/setup/deployment.md)** - Main deployment guide with quick start

**Official Resources:**
- [Gateway API Documentation](https://gateway-api.sigs.k8s.io/)
- [Gateway API Best Practices](https://gateway-api.sigs.k8s.io/guides/best-practices/)

## Prerequisites

- Kubernetes 1.26+ cluster
- Gateway API CRDs v1.2+ installed
- Gateway controller running (Istio, Envoy Gateway, Kong, etc.)
- Helm 3.x

Install Gateway API CRDs:
```bash
kubectl apply -f https://github.com/kubernetes-sigs/gateway-api/releases/download/v1.4.1/standard-install.yaml
```

## Quick Start

Export the secrets first (use your own keys; the token is a random one):

```bash
export NLP_MS_AUTH_TOKEN=$(openssl rand -base64 32)
export ANTHROPIC_API_KEY="your-anthropic-api-key"
export OPENAI_API_KEY="your-openai-api-key"
```

If one is unset, `printf` writes an empty value, and when all three are empty the chart renders no `nlp-ms-secrets` Secret and the install succeeds without telling you why, so export all three (or leave out the `secrets.*` entries you do not use).

The commands below pass the secrets (`$NLP_MS_AUTH_TOKEN` and the API keys, exported in your shell) to Helm through a values file from process substitution, `-f <(printf ...)`, not `--set secrets.*=...`: while `helm` runs, its arguments are readable by other users on the same host with `ps`. Run them in bash or zsh. See [Step 2 of the deployment guide](../../docs/ai-engine/setup/deployment.md#step-2-install-the-server).

**Plugin tokens (GitHub issue #619).** The chart version pinned below predates the plugin's authentication, so the commands work as written for it. From the chart version that has it, any install that gives the chart a `secrets.*` value also needs two different values for `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token` (`openssl rand -hex 32` for each), or the render stops with an error that names them. Add them to the values file the same way, and see [Plugin authentication](../../docs/ai-engine/setup/deployment.md#plugin-authentication) and the [Gateway API Deployment Guide](../../docs/ai-engine/setup/gateway-api.md), whose commands include them.

### Reference Pattern (RECOMMENDED for Production)

Platform team creates shared Gateway, application team references it:

```bash
# Application team deployment
helm install nlp-ms \
  oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:0.168.0 \
  --namespace nlp-ms \
  --create-namespace \
  --set gateway.name=cluster-gateway \
  --set gateway.namespace=gateway-system \
  -f <(printf 'secrets:\n  auth:\n    token: "%s"\n  anthropic:\n    apiKey: "%s"\n  openai:\n    apiKey: "%s"\n' \
    "$NLP_MS_AUTH_TOKEN" "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY") \
  --wait
```

**See [Gateway API Deployment Guide](../../docs/ai-engine/setup/gateway-api.md) for platform team Gateway setup.**

### Creation Pattern (Development/Testing Only)

Creates a Gateway per application (NOT RECOMMENDED for production):

```bash
helm install nlp-ms \
  oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:0.168.0 \
  --namespace nlp-ms \
  --create-namespace \
  --set gateway.create=true \
  --set gateway.className=istio \
  --set gateway.listeners.http.hostname=nlp-ms.example.com \
  -f <(printf 'secrets:\n  auth:\n    token: "%s"\n  anthropic:\n    apiKey: "%s"\n  openai:\n    apiKey: "%s"\n' \
    "$NLP_MS_AUTH_TOKEN" "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY") \
  --wait
```

## Why Reference Pattern?

### ✅ RECOMMENDED: Reference existing Gateway

- Platform team manages shared Gateway infrastructure
- No per-application cloud load balancer costs
- Centralized Gateway configuration and policies
- Follows Gateway API best practices
- Avoids kGateway Envoy deployment naming collisions

### ⚠️ NOT RECOMMENDED: Create Gateway per application

- Creates separate load balancer per app ($$$)
- Violates Gateway API separation of concerns
- Can cause kGateway Envoy deployment naming conflicts

## Configuration Examples

### Reference Mode Values

```yaml
gateway:
  name: "cluster-gateway"
  namespace: "gateway-system"
  timeouts:
    request: "3600s"
    backendRequest: "3600s"
```

### Creation Mode Values (Dev/Test Only)

```yaml
gateway:
  create: true
  className: "istio"
  listeners:
    http:
      enabled: true
      hostname: "nlp-ms.example.com"
  timeouts:
    request: "3600s"
    backendRequest: "3600s"
```

## Common Tasks

### Verify Deployment

**Check Gateway and HTTPRoute:**

```bash
# Check Gateway
kubectl get gateway -A

# Check HTTPRoute
kubectl get httproute -n nlp-ms
kubectl describe httproute -n nlp-ms

# Check Pods and Services
kubectl get pod,svc -n nlp-ms
```

**Get Gateway IP:**

```bash
# Reference mode
kubectl get gateway cluster-gateway -n gateway-system -o jsonpath='{.status.addresses[0].value}'

# Creation mode
kubectl get gateway -n nlp-ms -o jsonpath='{.items[0].status.addresses[0].value}'
```

**Verify MCP Connection:**

Verify the deployment through your MCP client by connecting to the configured endpoint. The client will validate the connection automatically.

## Need Help?

- **Full deployment guide:** [Gateway API Deployment Guide](../../docs/ai-engine/setup/gateway-api.md)
- **Troubleshooting:** [Gateway API Deployment Guide, Troubleshooting](../../docs/ai-engine/setup/gateway-api.md#troubleshooting)
- **Issues:** [GitHub Issues](https://github.com/prageethwarnak/nlp-ms/issues)
- **Discussions:** [GitHub Discussions](https://github.com/prageethwarnak/nlp-ms/discussions)
