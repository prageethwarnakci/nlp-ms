# qdrant-ingress Specification

## Purpose
Limits who can connect to the Qdrant the chart installs, which takes no API key, to the parts of the release that need it.

## Requirements

### Requirement: Only the plugin and Qdrant's own pods reach the chart's Qdrant
With `qdrant.enabled=true` and `qdrant.networkPolicy.enabled` true or absent, the chart SHALL render a NetworkPolicy that selects its Qdrant pods and admits, from pods of the release's namespace only, the `agentic-tools` plugin's pods to the REST port and the release's Qdrant pods to each other. It SHALL admit nothing else.

#### Scenario: The plugin
- **WHEN** a pod with the plugin's labels connects from the release's namespace
- **THEN** port 6333 is open to it, and ports 6334 and 6335 are not

#### Scenario: Another pod
- **WHEN** a pod without the plugin's or Qdrant's labels, or a pod of another namespace with any labels, connects
- **THEN** no port is open to it

#### Scenario: Replicas and the helm test
- **WHEN** the release runs more than one Qdrant replica, or `helm test` is run
- **THEN** the replicas form a cluster and replicate, and the test passes

#### Scenario: Ingest and search
- **WHEN** a document is ingested and searched for on an install with the policy
- **THEN** both succeed

### Requirement: The policy can be switched off, and is never switched off by a mistake
`qdrant.networkPolicy.enabled=false` SHALL render no policy for Qdrant. An absent value SHALL mean on. A value that is not a boolean, or a `networkPolicy` that is not a map, SHALL fail the render. With the policy off, the install notes SHALL say that nothing protects the chart's Qdrant.

#### Scenario: Upgrade with reused values
- **WHEN** a release from before this change is upgraded with `helm upgrade --reuse-values`
- **THEN** the policy is created

#### Scenario: A string instead of a boolean
- **WHEN** `--set-string qdrant.networkPolicy.enabled=false` is given
- **THEN** the render fails and names the value

#### Scenario: External Qdrant
- **WHEN** `qdrant.enabled=false`
- **THEN** no policy for Qdrant is rendered
