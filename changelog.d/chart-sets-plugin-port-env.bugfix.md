## Chart Sets PORT On Plugin Containers From plugins.<name>.port

The chart now sets the `PORT` environment variable of every plugin container it deploys (every `plugins.<name>` with an `image`) to `plugins.<name>.port`. Before, the value fed the `containerPort`, the probes, the Service and the plugin URL, but the process listened on `process.env.PORT || 8080`, so any port other than 8080 sent the probes and the Service to a port nothing listened on.

A `PORT` the plugin's own `env` defines wins and is not duplicated (only the exact, case-sensitive name `PORT` counts). A `PORT` inside an `envFrom` source cannot be read at render time, and Kubernetes gives `env` precedence over `envFrom`, so the chart's value wins there.

Upgrading rolls every chart-deployed plugin pod once, even with default values: the pod template gains a `PORT` environment variable. The plugin Deployment sets no `strategy`, so Kubernetes' default rolling update applies (with one replica: one extra pod is started first, the old pod stays until the new one is ready, no planned downtime), and the cluster needs room for one extra plugin pod while it rolls.

Also fixes `plugins.agentic-tools.env` failing to render with a YAML indent mismatch against the chart's own `QDRANT_URL` entry (GitHub issue #486): the chart's entries and the user's now share one indent.

`docs/ai-engine/setup/deployment.md` has a "Plugin listen port" section describing the behaviour, with a short note for older chart versions; the `port` comment in `values.yaml` and the `nlp-ms.pluginPort` error note describe it too.
