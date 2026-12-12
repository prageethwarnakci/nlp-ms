# Telemetry Guide

**Anonymous usage analytics to help improve nlp-ms.**

---

## Overview

### What it does

Collects anonymous telemetry to understand product usage patterns.

### Use when

- You want to help improve nlp-ms through anonymous usage data
- You need to configure telemetry settings for your organization
- You want to route telemetry to a self-hosted PostHog instance

Telemetry is **disabled by default**. There is no external default endpoint —
it stays fully inert until an operator explicitly opts in and configures a
PostHog host to send events to.

### Why we collect telemetry

This data helps us:

- Identify which tools are most valuable
- Discover errors users encounter in the wild
- Understand which AI providers to prioritize
- Make data-driven product decisions

Telemetry is **disabled by default (opt-in)** and requires both an explicit
enable flag and an operator-configured PostHog host to activate.

## What We Collect

We collect minimal, anonymous data about tool usage and server lifecycle.

| Event | Properties |
|-------|------------|
| `tool_executed` | Tool name, success/failure, duration, MCP client name |
| `tool_error` | Tool name, error type (class name only, not message) |
| `server_started` | Kubernetes version, deployment method |
| `server_stopped` | Uptime duration |
| `client_connected` | MCP client name and version, transport type |

All events include: nlp-ms version, AI provider, and whether this is a CI/test environment.

## What We Do NOT Collect

- User queries or intents
- Cluster names, namespaces, or resource data
- API keys or credentials
- IP addresses or geographic location
- Error messages (only error type/class names)
- Any personally identifiable information (PII)

## Instance Identity

Each installation is identified by an anonymous instance ID generated from a SHA-256 hash of the Kubernetes cluster's `kube-system` namespace UID. This hash cannot be reversed to identify the cluster.

## Opting In

Telemetry is disabled by default and does not activate on its own. To enable
it, set `NLP_MS_TELEMETRY=true` **and** point it at a PostHog host you
control via `NLP_MS_POSTHOG_HOST` (plus `NLP_MS_POSTHOG_KEY` for that
instance's project API key). There is no external default — if
`NLP_MS_TELEMETRY=true` is set without a configured host, telemetry logs a
warning and stays a no-op rather than sending data anywhere.

```yaml
# Helm values.yaml
extraEnv:
  - name: NLP_MS_TELEMETRY
    value: "true"
  - name: NLP_MS_POSTHOG_HOST
    value: "https://posthog.your-company.com"
  - name: NLP_MS_POSTHOG_KEY
    value: "<your-posthog-project-api-key>"
```

## Questions?

If you have questions about telemetry or privacy, contact nlp-ms maintainers (maintainers@example.com).
