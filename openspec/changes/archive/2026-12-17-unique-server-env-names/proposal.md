## Why

`extraEnv` is appended after the chart's own server variables, so an entry that overrides one leaves two entries of one name in the Deployment. `helm upgrade` merges variables by name and cannot patch such a list: it fails, leaves an added override out of the running server, or deletes both entries (GitHub issue #733).

## What Changes

- An `extraEnv` entry replaces the chart's entry of the same name. The server Deployment lists each name once, and so it does for a name `extraEnv` itself lists twice.
- A missing `optional` reference still leaves the server the chart's value: a literal is kept in a new Secret `<fullname>-env-defaults` loaded with `envFrom`; a Secret reference is kept under `NLP_MS_FALLBACK_<NAME>` and copied by a `/bin/sh` line at container start.
- **BREAKING**: the server container is renamed from `mcp-server` to `server`. Without it, a release that already lists a name twice loses that variable on upgrade.
- The chart refuses to render more than one `optional` entry over an earlier value of one name, or such a fallback for a name a shell cannot assign.
- No change to any MCP tool schema, REST shape, server code, plugin code or value name. No new dependency.

## Capabilities

### New Capabilities
- `server-env-overrides`: what `extraEnv` does to a variable the chart sets on the server, and how a release from an earlier chart upgrades.

### Modified Capabilities

(none)

## Impact

- Chart: `templates/deployment.yaml`, new `templates/_server-env.tpl` and `templates/server-env-defaults-secret.yaml`, comments.
- Tests: a helm render test, a cluster test with a fixture chart, the container name in existing tests.
- Docs: the deployment guide, a `breaking` changelog fragment.
- A breaking change for operators, so the human design gate in `AGENTS.md` applies.
