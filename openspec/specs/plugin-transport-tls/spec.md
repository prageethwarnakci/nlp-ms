# plugin-transport-tls Specification

## Purpose
Optional TLS between the agentic-tools plugin and everything that calls it: what the plugin serves, what each caller verifies before it sends a token, how certificates rotate, and what the chart refuses to render.

## Requirements

### Requirement: Transport is unchanged unless TLS is enabled
With `plugins.agentic-tools.tls.enabled` false, or `plugins.agentic-tools.tls` absent from the values, the chart SHALL render the same objects as it did without this capability: it gives the plugin no TLS file of its own, leaves the probes and the URL it writes for a plugin it deploys on HTTP, and passes a configured `endpoint` on as it is. Unless `AGENTIC_TOOLS_TLS_CERT_FILE` or `AGENTIC_TOOLS_TLS_KEY_FILE` is set through the plugin's `env` or `envFrom`, the plugin SHALL serve plain HTTP. The chart does not refuse the two there with TLS off: a plugin given both files that way serves TLS, while the probes and the URL the chart writes stay on HTTP.

#### Scenario: A default install
- **WHEN** the chart is rendered with no TLS value set
- **THEN** no workload mounts a plugin certificate or CA bundle and every plugin URL is as before

#### Scenario: An upgrade that reuses older values
- **WHEN** a release is upgraded with `--reuse-values` from values that have no `tls` key
- **THEN** the render succeeds with TLS off

### Requirement: With TLS on the plugin serves TLS only
When the plugin is started with both a certificate file and a key file, it SHALL serve every route, the health and readiness routes included, over TLS on its configured port, and SHALL serve no plaintext. Authentication SHALL behave as without TLS.

#### Scenario: A plaintext request
- **WHEN** a client sends a plain HTTP request to the plugin with TLS on
- **THEN** no route answers it

#### Scenario: A probe
- **WHEN** a client calls `GET /health` over TLS without a token
- **THEN** the plugin answers 200

### Requirement: The plugin does not start with unusable TLS material
The plugin SHALL exit with a non-zero status without listening, with an error that names the cause and holds no key material, when only one of the two files is configured, when a file cannot be read or parsed, when the key does not match the certificate, or when the certificate is expired or not yet valid.

#### Scenario: A key that does not match
- **WHEN** the plugin starts with a key that belongs to another certificate
- **THEN** it exits non-zero and never listens

#### Scenario: Only the certificate is configured
- **WHEN** the plugin starts with a certificate file and no key file
- **THEN** it exits non-zero and does not fall back to plaintext

### Requirement: A replaced certificate is served without a restart
The plugin SHALL start to use a replaced certificate and key for new connections within two minutes of the files changing, without a restart. It SHALL keep the pair it has, and log an error, when the replacement would fail the start-up checks. It SHALL log the serial number and expiry of the certificate it serves, at start and each time it applies a new pair. While fewer than 14 days of validity remain it SHALL log a warning at least once a day.

#### Scenario: A renewal
- **WHEN** both files are replaced with a valid new pair
- **THEN** a new connection is served the new certificate and the log names its serial number

#### Scenario: A broken replacement
- **WHEN** the files are replaced with a pair that does not match
- **THEN** new connections are still served the previous certificate and an error is logged

### Requirement: Every caller the chart wires verifies the plugin
With TLS on, the server, the knowledge ingestion Job, the KB sync CronJob and its hook Job and the KB reconcile CronJob SHALL call the plugin at an `https://` URL and verify its certificate, host name included, against the configured CA bundle. No caller's pod SHALL hold the plugin's private key.

#### Scenario: All four callers
- **WHEN** the chart is rendered with TLS on and both KB CronJobs enabled
- **THEN** each caller has the same `https://` host name and the CA bundle, and only the plugin's pod mounts the TLS Secret

#### Scenario: A certificate from another CA
- **WHEN** the plugin presents a certificate that the bundle does not vouch for, even one that a public or corporate CA signed
- **THEN** the caller fails the request and sends no token

#### Scenario: A certificate for another name
- **WHEN** the certificate's DNS names do not include the host the caller called
- **THEN** the caller fails the request and sends no token

### Requirement: A caller never falls back
A plugin entry that names a CA bundle SHALL be called only over TLS verified against that bundle. The client SHALL refuse such an entry when its URL is not `https://`, SHALL send nothing when the bundle cannot be read or holds no certificate, and SHALL NOT retry a failed verification by another transport or trust store. It SHALL use a replaced bundle from its next request, without a restart.

#### Scenario: A listener that speaks plaintext
- **WHEN** a caller configured for TLS reaches a listener that does not speak TLS
- **THEN** the request fails and no token is sent

#### Scenario: A plaintext URL with a bundle
- **WHEN** a plugin entry has a CA bundle and an `http://` URL
- **THEN** the configuration is refused with an error that names the entry

#### Scenario: A missing bundle
- **WHEN** the bundle file does not exist
- **THEN** the request fails with a controlled error and no connection is made

#### Scenario: A CA rotation
- **WHEN** the bundle is replaced by one that holds the old and the new CA, and the plugin's certificate is then issued by the new CA with an authority key identifier
- **THEN** calls keep succeeding without a restart of the caller

### Requirement: The ingestion Job is admitted with TLS on
With TLS on and the Job admission policy rendered, the cluster SHALL admit the ingestion Job that the server builds, which mounts the CA bundle ConfigMap and no Secret volume.

#### Scenario: An ingest with TLS on
- **WHEN** a document is ingested on an install with TLS and the policy on, with and without a corporate CA
- **THEN** the Job is created, verifies the plugin and the ingest succeeds

### Requirement: An incomplete TLS configuration does not render
With TLS on, the render SHALL fail, naming the value, when no CA bundle ConfigMap is named, when the chart deploys the plugin and no certificate Secret is named, when an external plugin's endpoint is not `https://`, when the plugin's `env` sets a variable the chart owns for TLS, or when `extraEnv` sets the server's plugin configuration, the ingestion Job's plugin URL or its CA bundle variables. These refusals apply with the plugin disabled too, except the one for the certificate Secret, which only a plugin the chart deploys needs. A `tls` value that is not a map, or an `enabled` that is not a boolean, SHALL fail the render.

#### Scenario: No bundle
- **WHEN** `tls.enabled` is true and `tls.caBundle.configMapName` is empty
- **THEN** the render fails and names that value

#### Scenario: A plugin configuration override
- **WHEN** `tls.enabled` is true and `extraEnv` sets `NLP_MS_PLUGINS_CONFIG`
- **THEN** the render fails and names the variable

#### Scenario: A plaintext external endpoint
- **WHEN** `tls.enabled` is true and the plugin's `endpoint` begins with `http://`
- **THEN** the render fails
