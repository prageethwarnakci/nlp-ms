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

### Kyverno Not Installed, or Not Known

The `kyverno` part of the report has two different "no" answers, and a third state between "installed" and "ready". `reason` and `error` tell them apart.

**Not installed**: the cluster answered that the Kyverno CustomResourceDefinition `clusterpolicies.kyverno.io` does not exist (kubectl's `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" not found`). This is the only answer that means Kyverno is not installed. Kyverno 1.20 still serves that CRD, as a deprecated type it no longer enforces; a 1.20 install whose chart turns it off (`crds.groups.kyverno.clusterpolicies=false`) is reported as not installed. A NotFound that does not name that CRD, such as the generic "the server could not find the requested resource" that kubectl prints when its requests reach a server that is not the API server and that answers 404, is not this answer.

```json
"kyverno": {
  "installed": false,
  "policyGenerationReady": false,
  "reason": "Kyverno CRDs not found in cluster - Kyverno is not installed"
}
```

**Installed, but not ready**: the CRD exists, and the cluster answered that the Deployment `kyverno-admission-controller` (namespace `kyverno`) or the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg` does not exist (NotFound), or the Deployment's ready replicas are fewer than its replicas. `installed` is `true`, `policyGenerationReady` is `false` and `reason` is `Kyverno deployment is not ready`, `Kyverno admission webhook is not ready` or `Kyverno deployment and admission webhook are not ready`. A NotFound is the only answer for these two objects that means "not ready" (GitHub issue #692).

**Not known**: the read of the CRD, the Deployment or the webhook configuration failed in any other way, so the tool cannot say whether Kyverno is installed, or whether it is ready. There is no `reason`, and `error` names what was read (`CRD`, `Deployment` or `webhook configuration`) and ends with the kind of the failure. The check stops at the first read that is not known: after an unknown CRD the Deployment is not read, and after an unknown Deployment the webhook configuration is not read. When the webhook configuration is the read that is not known, the `version` of the Deployment that was found is left out too.

```json
"kyverno": {
  "installed": false,
  "policyGenerationReady": false,
  "error": "Kyverno status unknown: the read of the Kyverno CRD failed (FORBIDDEN)"
}
```

For example, an account that may read the CRD but not the Deployment gets:

```json
"kyverno": {
  "installed": false,
  "policyGenerationReady": false,
  "error": "Kyverno status unknown: the read of the Kyverno Deployment failed (FORBIDDEN)"
}
```

| `error` ends with | What happened | What to check |
|---|---|---|
| `(FORBIDDEN)` | The cluster refused the server's account the read | The account needs `get` on the CRD `clusterpolicies.kyverno.io`, on the Deployment `kyverno-admission-controller` in the `kyverno` namespace and on the ValidatingWebhookConfiguration `kyverno-resource-validating-webhook-cfg`. The chart's default rules include them; an account of your own needs them too (see [Kubernetes RBAC](../setup/deployment.md#kubernetes-rbac)) |
| `(KUBECTL_ERROR)` | kubectl, or the plugin's run of it, failed in another way: its own 30-second timeout, an API server it could not reach, another answer of the API server, a NotFound that does not name the object (the CRD, and the other two reads when the plugin sends no `errorKind`), a missing kubectl binary, output that could not be read, or a read that finished but wrote something other than a warning to stderr (the plugin treats that as a failure) | That the plugin's kubectl reaches the cluster with its credentials (in-cluster configuration or a kubeconfig), that the API server answers in time, and what kubectl writes to stderr |
| `(PLUGIN_NOT_AVAILABLE)`, `(UNKNOWN_TOOL)` or `(TOOL_EXECUTION_FAILED)` | The plugin did not run the read | That the plugin is deployed and registered, at a version that has the `kubectl_get_resource_json` tool |
| `(PLUGIN_ERROR)` | The plugin answered with another failure | The plugin's state |

The kind comes from the plugin's own `errorKind` (`NotFound`, `Forbidden`, `Timeout` or `Other`) when it sends one, and from kubectl's text for an older plugin that does not: for the Deployment and the webhook configuration, kubectl's NotFound line for that object (`Error from server (NotFound): deployments.apps "kyverno-admission-controller" not found`, and the same for `validatingwebhookconfigurations.admissionregistration.k8s.io "kyverno-resource-validating-webhook-cfg"`) at the start of a line, and a line that starts `Error from server (Forbidden)`. The CRD is always read from the text, because a NotFound reason alone does not say which object is missing. `Timeout` and `Other` are both `(KUBECTL_ERROR)`. A current plugin's `NotFound` for the Deployment or the webhook configuration is the API server's reason only: it does not say which object is missing or which server answered, so the check relies on the CRD read just before it having been answered by the API server, and a NotFound from a server that is not the API server after that read would read as "not ready". The examples above are the exact results of the unit tests of the check, not output captured from a live cluster.

The report names only the kind. The text of a failure that the plugin answered can hold the name of an account or a URL, so it is not copied into the report. A call that raises (the plugin cannot be reached, its request fails, returns an HTTP error or times out) is reported as `Kyverno detection via plugin failed: <text>` in `error`, with the text bounded and redacted as the next section describes. That is also "not known", with no `reason`. A server whose plugin registry is not initialised makes no call at all: it reports `Kubernetes plugins not available` in `error`, which is also "not known".

An `installed: false` that comes with an `error` is "not known", not "not installed", also when the failed read was the Deployment's or the webhook configuration's and the CRD exists. `summary.kyvernoPolicyGeneration` is `not-ready` in all of these cases, and `kyverno-policy-generation` is not in `summary.capabilities`, because policy generation is not known to be ready; the `kyverno` object is where "not ready" (a `reason`) and "not known" (an `error`) are told apart.

### How Much of a Dependency's Error the Report Shows

Each check says why its dependency is unreachable in the dependency's own words: `error` of the Vector DB, of each collection, of the AI provider, of Kubernetes and of the capability system, `reason` of the embedding service, and the capability system's `rawError`. `error` of Kyverno is the same when the call to the plugin raises (its request fails, returns an HTTP error or times out); when the call comes back with a failure, from the plugin manager, the plugin or kubectl, it names only the kind of the failure ([Kyverno Not Installed, or Not Known](#kyverno-not-installed-or-not-known)). Each of these texts is cut to one line of at most 500 characters, ending with `...(truncated)` when it was longer. Bearer tokens, URL user info and query strings, and the values of keys such as `token`, `password` or `api_key` are replaced with `***`. The Vector DB's `url`, the configured `QDRANT_URL`, is redacted the same way, so `https://user:password@qdrant:6333/?api_key=...` is reported as `https://***@qdrant:6333/?***`. The redaction is best-effort: a secret in a shape it does not recognise stays in the text, so treat the report as you would a server log (GitHub issue #385).

## See Also

- **[Deployment Guide](../setup/deployment.md)** - Server deployment and configuration
- **[Tools and Features Overview](overview.md)** - Browse all available tools
