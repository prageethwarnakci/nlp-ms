## MODIFIED Requirements

### Requirement: A refused discovery is readable in the caller's log
When a plugin discovery attempt fails because the plugin answered HTTP 401 or 403 (read from the error's structured `status`), because the variable named by `tokenEnvVar` is unset, empty or fails the token check, because the request failed with one of the client's TLS codes, or because the CA bundle named by the plugin entry cannot be used, the server and every worker SHALL write a warning that names the plugin and the status, the variable, the code, or the bundle's path, once per failed attempt, at a level the workers' default log level shows. The TLS codes are `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_SIGNATURE_FAILURE`, `CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID`, `ERR_TLS_CERT_ALTNAME_INVALID`, `EPROTO` (what answered does not speak TLS), `TLS_LEAF_UNVERIFIED` (Node's `UNABLE_TO_VERIFY_LEAF_SIGNATURE`) and `TLS_ISSUER_UNKNOWN` (Node's `UNABLE_TO_GET_ISSUER_CERT` codes); they are warned about for an `https://` entry whether or not it names a CA bundle. A certificate fault with a code not listed here (for example `INVALID_PURPOSE`, a certificate that is not for server authentication) is not warned about: it is logged like any other failure. The line SHALL NOT contain the token, the response body or any other text the plugin sent, the certificate's names and subject included. A discovery failure of any other kind (no connection, a timeout) SHALL keep being logged as before.

#### Scenario: A worker is refused
- **WHEN** a KB reconcile worker starts with a wrong worker token and the plugin answers its `describe` with 401
- **THEN** the worker's log, at its default level, has a warning with the plugin name `agentic-tools` and the status 401, the worker exits non-zero, and nothing in the log contains the token

#### Scenario: The variable is empty or invalid
- **WHEN** a worker starts with `tokenEnvVar` naming a variable that is unset, empty, or holds a value that is too short or holds a character a token cannot hold
- **THEN** the worker's log has a warning that names the variable and does not copy or interpolate the value

#### Scenario: A certificate the bundle does not vouch for
- **WHEN** a worker's discovery meets a certificate signed by a CA that is not in its bundle
- **THEN** the worker's log, at its default level, has a warning with the plugin name and a code from the table other than `UNKNOWN`

#### Scenario: An external plugin without a bundle
- **WHEN** a discovery of an entry with an `https://` URL and no `caCertFile` meets a certificate that the default trust store does not vouch for
- **THEN** the log has the same warning with the plugin name and the code

#### Scenario: The plugin is down
- **WHEN** a discovery attempt fails with a refused connection
- **THEN** the failure is logged as it was before this change

### Requirement: The knowledge ingestion Job gets the worker token by secret reference only
When the server's environment names the Secret key that holds the worker token (`KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME`), the Job manifest the server builds for an ingest SHALL name `tokenEnvVar` in the Job's plugin configuration and SHALL give the Job container an environment entry of that name whose value is a `secretKeyRef` to that key of the Secret named by `KNOWLEDGE_INGESTION_SECRET_NAME`. The manifest SHALL NOT contain the token value in any field, whether or not the server process itself holds that value in its own environment. When the key name is set and the Secret name is not, the server SHALL fail the ingest with a controlled error that holds no value, before any Job is submitted. When the key name is unset the manifest SHALL have no token entry and no `tokenEnvVar` and, unless plugin TLS adds its CA bundle (capability `plugin-transport-tls`), SHALL be exactly the manifest earlier versions built.

#### Scenario: Authentication is configured
- **WHEN** the server has the Secret name and the worker-token key name set and builds an ingest Job
- **THEN** the Job's plugin configuration carries `tokenEnvVar` and the container env has that variable as a `secretKeyRef`, and a search of the whole manifest for the token value finds nothing

#### Scenario: The server holds a token value in its environment
- **WHEN** the server process has the same variable set to a literal value and builds an ingest Job
- **THEN** the manifest still carries only the `secretKeyRef`, never the literal

#### Scenario: The Secret name is missing
- **WHEN** the key name is set and `KNOWLEDGE_INGESTION_SECRET_NAME` is not
- **THEN** the ingest fails with a controlled error before `kubectl_apply` is called

#### Scenario: Authentication is not configured
- **WHEN** `KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME` is unset
- **THEN** the manifest has no token env entry and no `tokenEnvVar`
