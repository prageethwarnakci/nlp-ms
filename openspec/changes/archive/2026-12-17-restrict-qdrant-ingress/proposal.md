## Why

The Qdrant the chart installs takes no API key and has no NetworkPolicy, so any pod in any namespace can read, change and delete the knowledge base, round the plugin's bearer tokens and NetworkPolicy (GitHub issue #725).

## What Changes

- The chart renders a NetworkPolicy for its Qdrant: ingress from the `agentic-tools` plugin's pods to the REST port, and from the release's Qdrant pods to each other.
- New value `qdrant.networkPolicy.enabled`, a boolean, default `true`.
- **BREAKING**: every other client of the chart's Qdrant is blocked (a metrics scrape, an ingress or load balancer, a backup job, an operator's own client) until it gets a NetworkPolicy of its own.
- No API key is added to the chart's Qdrant. No change to any MCP tool schema, REST shape, server code or plugin code. No new dependency.

## Capabilities

### New Capabilities
- `qdrant-ingress`: who can connect to the chart's Qdrant.

### Modified Capabilities

(none)

## Impact

- Chart: `templates/qdrant-networkpolicy.yaml`, a helper, `values.yaml`, `NOTES.txt`.
- Tests: a helm render test and a cluster test.
- Docs: the deployment guide, `SECURITY.md`, `docs/troubleshooting.md` (its Qdrant check ran from the server's pod).
- A security-model change with a `breaking` changelog fragment, so the human design gate in `AGENTS.md` applies.
