# plugin-execute-authentication Specification

## Purpose
Makes the agentic-tools plugin refuse a call to `POST /execute` that does not carry a valid bearer token, and limits the tools the holder of each credential may invoke, so the ingest and sync workers cannot run `kubectl_*` tools and a pod that holds no token cannot write to the cluster through the plugin's permissions. An operator can switch authentication off (`AGENTIC_TOOLS_AUTH_DISABLED=true`); the plugin then accepts any caller that reaches it. As defence in depth, the chart also renders a NetworkPolicy for the plugin, which a cluster network plugin may not enforce and which does not block the plugin's own node.

## Requirements

### Requirement: Every call to `POST /execute` needs a valid bearer token
While authentication is enforced, that is unless it is switched off with `AGENTIC_TOOLS_AUTH_DISABLED=true` ("The plugin starts closed"), the plugin SHALL answer a `POST /execute` request, whatever its `hook`, only when it carries an `Authorization: Bearer <token>` header whose token equals the plugin's server token or its worker token, compared in constant time. A request with no `Authorization` header, a scheme other than `Bearer`, an empty token or a token that equals neither configured token SHALL be answered with HTTP 401, a `WWW-Authenticate: Bearer` header and the fixed body `{"error":"Unauthorized"}`. The body, and every log line the plugin writes about the refusal, SHALL NOT contain the presented token, the configured tokens, the request body or any part of them. The scenarios below assume enforced authentication.

#### Scenario: No credential
- **WHEN** a client sends `POST /execute` with `{"hook":"invoke","payload":{"tool":"kubectl_apply","args":{"manifest":"..."}}}` and no `Authorization` header
- **THEN** the plugin answers 401 with `WWW-Authenticate: Bearer`, runs no tool, and nothing is applied to the cluster

#### Scenario: A wrong token
- **WHEN** a client sends the same request with `Authorization: Bearer <a value that is neither configured token>`
- **THEN** the plugin answers 401 with the same fixed body, and the response and the plugin's log do not contain the value

#### Scenario: A malformed header
- **WHEN** a client sends `Authorization: Basic <anything>`, `Authorization: Bearer` with no token, or `Authorization: Bearer   `
- **THEN** the plugin answers 401

#### Scenario: A configured token of the same length as the presented one
- **WHEN** a client presents a token that has the same length as a configured token and differs in one character
- **THEN** the plugin answers 401, and the comparison does not stop at the first differing character

#### Scenario: A valid server token
- **WHEN** a client sends `POST /execute` with `Authorization: Bearer <the server token>` and a valid `describe` or `invoke` body
- **THEN** the plugin handles the request exactly as it did before authentication existed

### Requirement: The credential decides which tools its holder may invoke
While authentication is enforced, that is unless it is switched off with `AGENTIC_TOOLS_AUTH_DISABLED=true` ("The plugin starts closed"), the plugin SHALL let the holder of the server token invoke every tool it exposes. With authentication switched off it SHALL let any caller invoke every tool it exposes. It SHALL let the holder of the worker token invoke only `vector_query`, `vector_delete`, `vector_update_payload`, `vector_store`, `vector_list`, `knowledge_chunk` and `collection_initialize`, a fixed list in the plugin's code that is not read from configuration or from the request, so a tool added to the plugin later is refused to the worker token until the list is changed. A `hook: "invoke"` request from the worker token for any other tool name, a tool the plugin does not have included, SHALL be answered with HTTP 403 and a fixed body that does not repeat the tool name, and no tool code SHALL run. The plugin SHALL log each such denial, and in that line SHALL name the tool only when it is one of the plugin's registered tool names; for any other string it SHALL log a fixed category and nothing the caller sent, because the caller may have put a credential there. A `hook: "describe"` request SHALL be answered for either valid token. The scenarios below assume enforced authentication.

#### Scenario: The worker token asks for a cluster-writing tool
- **WHEN** a client sends `{"hook":"invoke","payload":{"tool":"kubectl_apply","args":{"manifest":"..."}}}` with the worker token
- **THEN** the plugin answers 403, runs no `kubectl`, and the manifest is not applied

#### Scenario: The worker token asks for every other tool outside its list
- **WHEN** a client holding the worker token invokes `kubectl_exec_command`, `kubectl_logs`, `kubectl_get_resource_json`, `kubectl_version`, `vector_search`, `vector_search_keywords`, `vector_get`, `collection_stats` or `vector_delete_all`
- **THEN** the plugin answers 403 for each of them

#### Scenario: The worker token asks for a tool in its list
- **WHEN** a client holding the worker token invokes `knowledge_chunk`, or `vector_query`, `vector_delete`, `vector_update_payload`, `vector_store`, `vector_list` or `collection_initialize` on the `knowledge-base` collection
- **THEN** the plugin runs the tool as it did before authentication existed

#### Scenario: A tool name that is a credential
- **WHEN** a client holding the worker token sends `{"hook":"invoke","payload":{"tool":"<a string shaped like a token>"}}`
- **THEN** the plugin answers 403, and neither the response nor any line the plugin logs contains that string; the denial is logged with the tool category `unregistered`

#### Scenario: A registered tool the worker may not call
- **WHEN** a client holding the worker token invokes `kubectl_apply`
- **THEN** the plugin's denial log line names `kubectl_apply` and the worker class, and holds no argument or body text

#### Scenario: Discovery with either credential
- **WHEN** a client sends `{"hook":"describe"}` with the server token, and again with the worker token
- **THEN** the plugin answers both with its name, version and tool list

#### Scenario: A tool name that is a property of every JavaScript object
- **WHEN** a client holding the server token invokes the tool `constructor`, `toString` or `hasOwnProperty`
- **THEN** the plugin answers with its `UNKNOWN_TOOL` error and runs nothing

### Requirement: Authentication happens before the request body is read
While authentication is enforced, that is unless it is switched off with `AGENTIC_TOOLS_AUTH_DISABLED=true` ("The plugin starts closed"), the plugin SHALL decide a request's authentication from its headers alone, before it reads any of the request body, so a caller without a valid token cannot make the plugin buffer a body. The scenarios below assume enforced authentication.

#### Scenario: Two Authorization headers
- **WHEN** a client sends two `Authorization` headers, in either order, the first of which is the server token
- **THEN** the plugin answers 401, because more than one is malformed

#### Scenario: An unauthenticated caller sends a large body
- **WHEN** a client with no valid token sends `POST /execute` with a body of 50 MiB
- **THEN** the plugin answers 401 without having read the body into memory

#### Scenario: An unauthenticated caller asks to send a body with Expect: 100-continue
- **WHEN** a client with no valid token sends `POST /execute` with `Expect: 100-continue` and a large `Content-Length`
- **THEN** the plugin answers 401 without sending `100 Continue`, and never reads the body

### Requirement: The health and readiness probes stay open
`GET /health` and `GET /ready` SHALL be answered without any credential, as before, because the kubelet that calls them sends none. Every other path and method SHALL behave as before, and `POST /execute` is the only route that runs a tool.

#### Scenario: A probe without a token
- **WHEN** a client sends `GET /health` or `GET /ready` with no `Authorization` header
- **THEN** the plugin answers 200

### Requirement: The plugin starts closed
The plugin SHALL read its server token from `AGENTIC_TOOLS_SERVER_TOKEN` and its worker token from `AGENTIC_TOOLS_WORKER_TOKEN`, and SHALL enforce authentication when both are valid and differ, where a valid token, after surrounding whitespace is trimmed, has 32 or more characters, all visible ASCII (0x21 to 0x7E); it SHALL compare the trimmed values. When `AGENTIC_TOOLS_AUTH_DISABLED` is `true` it SHALL run without authentication and write a warning at start that states it. In every other case, a missing token, an empty token, a token shorter than 32 characters, a token with a space, a control character or a non-ASCII character inside it, two equal tokens, SHALL make it write an error that names the variables, and not the values, and exit with a non-zero status without listening. It SHALL NOT serve `POST /execute` without authentication unless the opt-out is set.

#### Scenario: Both tokens set
- **WHEN** the plugin starts with two different tokens of 32 or more visible-ASCII characters
- **THEN** it listens and enforces authentication

#### Scenario: A token is missing
- **WHEN** the plugin starts with only one token set, or none, and the opt-out is not set
- **THEN** it exits non-zero, its error names `AGENTIC_TOOLS_SERVER_TOKEN` and `AGENTIC_TOOLS_WORKER_TOKEN`, and it never listens

#### Scenario: The two tokens are equal
- **WHEN** the plugin starts with the same value in both variables
- **THEN** it exits non-zero, because the worker token would then carry the server's reach

#### Scenario: The explicit opt-out
- **WHEN** the plugin starts with `AGENTIC_TOOLS_AUTH_DISABLED=true`
- **THEN** it listens, serves `POST /execute` without a credential as it did before this change, and its start-up log says that authentication is disabled

#### Scenario: A token with a trailing newline
- **WHEN** the plugin starts with a worker token whose value ends in a newline, as a Secret made from a file does, and a worker sends the same token from its own environment
- **THEN** the plugin compares the trimmed values, starts, and authenticates the worker

#### Scenario: A token with an inner space or control character
- **WHEN** the plugin starts with a token that has a space, a control character or a non-ASCII character inside it
- **THEN** it writes an error that names the variable and does not copy or interpolate the value, and exits with a non-zero status without listening

### Requirement: The server's plugin client sends the credential and never leaks it
A plugin entry in the server's plugin configuration (`NLP_MS_PLUGINS_CONFIG` or `/etc/nlp-ms/plugins.json`) MAY carry `tokenEnvVar`, the name of an environment variable. When it does, the client SHALL send `Authorization: Bearer <the value of that variable>` on every request to that plugin, `describe` and `invoke` alike, and only in that header, never in the URL. When the variable is unset or empty the client SHALL fail the request with an error that names the variable and no value, before any network call. When a plugin entry has no `tokenEnvVar`, the client SHALL send no `Authorization` header, as before. The chart and the server's own code SHALL NOT put the token in the configuration, a URL, a manifest, a log line or an error text. The client's own errors, logs, stored metadata and returned values SHALL NOT contain the token or its encoded forms where the text comes from the platform, from the answering side or from the handling of the token; text that the caller or the operator's configuration supplies (the plugin name, the URL, the name of the variable, the tool name, the session ID) is logged as before, because whoever supplies it already holds the credential or can read the configuration. For a request that carried a credential, the client SHALL NOT copy any part of the response body into an error message or a log line: a non-2xx answer SHALL raise `PluginClientError` with the fixed message `Plugin returned HTTP <status>` and the status in a structured `status` field, and a 2xx body that cannot be parsed SHALL raise a fixed message that holds no text from the body or from the parser. Callers that need the status SHALL read the field, not parse the message. A transport or timeout failure of a credentialed request SHALL carry only an error name and a code, each looked up in a finite table of known values and written as the table's own literal, with `UNKNOWN` for anything not in the table, never a string taken from the error, and no raw cause. The token SHALL be used only after surrounding whitespace is trimmed and only when what remains is 32 or more characters, all visible ASCII (0x21 to 0x7E); otherwise the client SHALL fail the request before any network call with an error that names the variable and is built from fixed text only: an invalid value SHALL NOT be copied or interpolated into any error or log line. No fixed literal and no fixed message that the client writes for a credentialed request SHALL contain a run of 32 or more consecutive visible-ASCII characters, so that none can contain a valid token. For every 2xx JSON answer to a credentialed request, `describe` and `invoke` alike, the client SHALL walk the answer at any depth without reading any field by name, and when any string value or object key contains the token or its percent-encoded, base64 or base64url form it SHALL raise `PluginClientError` with the fixed message `Plugin returned a response that contains the credential` and write one warning that names the plugin and nothing from the answer; it SHALL NOT rewrite an answer, and an answer that does not contain the token SHALL be returned exactly as parsed. An answer nested deeper than 64 levels SHALL be treated as unreadable. Requests without `tokenEnvVar` keep their existing error text.

#### Scenario: A configured token
- **WHEN** the configuration has `{"name":"agentic-tools","url":"...","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}` and that variable holds `T`
- **THEN** every request to the plugin carries `Authorization: Bearer T`

#### Scenario: The variable is empty
- **WHEN** the configuration names a `tokenEnvVar` whose variable is unset or empty
- **THEN** the request fails with a controlled error that names the variable, and no request is sent

#### Scenario: The plugin refuses the token
- **WHEN** the plugin answers 401 or 403
- **THEN** the client's error has that status in its `status` field and the fixed message above, and neither the error nor any log line contains the token

#### Scenario: A token with an inner control character
- **WHEN** the variable holds a value with a newline or a NUL inside it
- **THEN** the request fails before any network call with an error that names the variable and does not copy or interpolate the value, so the whole value appears in no log line or error text

#### Scenario: A transport failure carries no free text
- **WHEN** a credentialed request fails because the platform's fetch rejects with an error whose name, code, message and cause message are all the token or token-shaped
- **THEN** the thrown error and the transport log line contain only fixed literals (`UNKNOWN` for these), no raw cause, and neither the token nor its encoded forms

#### Scenario: A credentialed request meets a redirect
- **WHEN** the plugin's endpoint answers a credentialed `describe` or `invoke` with a redirect (301, 302, 303, 307 or 308), to the same origin or to another one
- **THEN** the call fails with the fixed transport error, the redirect target receives no request carrying the credential, and neither the token, the `Location` value nor the cause's message appears in the error or in any log line; a request with no `tokenEnvVar` is not affected

#### Scenario: Valid discovery metadata echoes the token
- **WHEN** a server answers a credentialed `describe` with valid JSON in which the received token, raw, percent-encoded, in base64 or in base64url, appears in the `version`, a tool `name`, an `inputSchema` property name or a nested schema description
- **THEN** the call fails with the fixed `Plugin returned a response that contains the credential` error, no part of the answer reaches the caller, a log line or the stored plugin metadata, and one warning names the plugin

#### Scenario: A valid invoke failure echoes the token
- **WHEN** a server answers a credentialed `invoke` with `success:false` and the received token in `error.message`, in `error.details` or in a nested result
- **THEN** the call fails with the same fixed error, and the log lines written for it contain none of the four forms

#### Scenario: An ordinary answer is unchanged
- **WHEN** a credentialed `describe` or `invoke` answer contains none of the four forms
- **THEN** the client returns it exactly as parsed, with every key and value as sent

#### Scenario: A short token
- **WHEN** the client's variable, or the plugin's token, has fewer than 32 characters after trimming
- **THEN** the client fails before any network call, or the plugin refuses to start, with an error that names the variable and does not copy or interpolate the value

#### Scenario: The answering side echoes the Authorization header
- **WHEN** a server that is not `agentic-tools` answers a credentialed request with 401, 403 or 500 and a body that repeats the received `Authorization` value, or with 200 and a non-JSON body that repeats it
- **THEN** the error's message and its `cause` chain, and every log line written during the call, contain neither the token nor its three encoded forms

#### Scenario: No `tokenEnvVar`
- **WHEN** a plugin entry has no `tokenEnvVar`
- **THEN** its requests carry no `Authorization` header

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

### Requirement: The chart wires one credential to every workload that calls the plugin
With `plugins.agentic-tools.auth.enabled` true (the default), or absent from the values of a release upgraded with `--reuse-values`, the chart SHALL: give the agentic-tools plugin container `AGENTIC_TOOLS_SERVER_TOKEN` and `AGENTIC_TOOLS_WORKER_TOKEN` as `secretKeyRef` entries to two keys of the Secret named `secrets.name` (key names from new `secrets.pluginServerToken.keyName` and `secrets.pluginWorkerToken.keyName` values), not optional, so a pod whose Secret lacks a key does not start; give the server container `PLUGIN_AUTH_AGENTIC_TOOLS` from the server-token key and put `tokenEnvVar` `PLUGIN_AUTH_AGENTIC_TOOLS` in the agentic-tools entry of the server's plugin ConfigMap; give the KB sync CronJob, its hook Job and the KB reconcile CronJob `PLUGIN_AUTH_AGENTIC_TOOLS` from the worker-token key and the same `tokenEnvVar` in their plugin configuration; and give the server `KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME` with the worker-token key name. For each workload the chart SHALL render the token environment entry and the `tokenEnvVar` together or neither, so a caller never omits the header while the plugin enforces. The chart SHALL write the two keys into the chart's Secret only from values the operator supplies (`secrets.pluginServerToken.token`, `secrets.pluginWorkerToken.token`); it SHALL NOT generate a token. The chart owns the Secret `secrets.name` entirely when it renders it (when at least one credential value, the two token values included, is supplied) and not at all when it renders none; a Secret that is partly rendered by the chart and partly edited by an operator is unsupported. When the chart renders the Secret and authentication is enabled, the render SHALL fail unless both token values are supplied and differ, with a message that names the two values; when the chart renders no Secret it SHALL require no token value, because the operator's Secret is not visible to it. When the chart owns the Secret and authentication is enabled, the pod templates of the plugin Deployment and of the server Deployment SHALL carry a `checksum/plugin-auth` annotation derived from the two token values, so that changing a token and running `helm upgrade` replaces both Deployments' pods; otherwise it SHALL render no such annotation. With `plugins.agentic-tools.auth.enabled` false the chart SHALL set `AGENTIC_TOOLS_AUTH_DISABLED=true` on the plugin and render none of the token entries, `tokenEnvVar` fields or the key-name variable above. No rendered object SHALL contain a token value other than the Secret the chart creates from the supplied values. Whenever `plugins.agentic-tools` is enabled, the render SHALL also fail for a `plugins.agentic-tools.env` or `envFrom` that is neither unset nor a list, for an `env` entry that is not a map whose `name` is a non-empty string, and for an `env` entry named `AGENTIC_TOOLS_AUTH_DISABLED`, `AGENTIC_TOOLS_SERVER_TOKEN` or `AGENTIC_TOOLS_WORKER_TOKEN`, and no message SHALL print the value of an entry. The render SHALL also fail when a plugin token key name that is used equals the other plugin token key name, or a key name of the Secret `secrets.name` that another credential or reference uses, with a message that names the two values and the key and no token. A plugin token key is used with authentication on, whoever owns the Secret, and whenever the chart writes that token into a Secret it owns, authentication on or off and the plugin enabled or not.

#### Scenario: A default install with the Secret managed outside the chart
- **WHEN** the chart is rendered with default values
- **THEN** the plugin Deployment, the server Deployment, the KB sync CronJob and hook Job and the KB reconcile CronJob each carry the `secretKeyRef` entries above, and no `Secret` object holds a token

#### Scenario: The chart creates the Secret
- **WHEN** both token values are supplied
- **THEN** the chart's Secret has the two keys under the configured key names, and no other rendered object contains either value, and the plugin and server pod templates carry a `checksum/plugin-auth` annotation that is not equal to the plain token values

#### Scenario: A token value changes
- **WHEN** the chart is rendered twice with a different `secrets.pluginServerToken.token` and everything else equal
- **THEN** the `checksum/plugin-auth` annotation differs between the two renders, on the plugin Deployment and on the server Deployment

#### Scenario: A Secret the operator manages
- **WHEN** no `secrets.*` value is supplied
- **THEN** the chart renders no Secret, no `checksum/plugin-auth` annotation, and does not fail for a missing token value

#### Scenario: The chart owns the Secret but a token value is missing
- **WHEN** only `secrets.auth.token` is supplied (the release was chart-owned before this change) and neither token value is
- **THEN** the render fails with a message that names `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token`, and also names the ways out: supply both, disable authentication, or manage the whole Secret outside the chart

#### Scenario: The chart owns the Secret with authentication disabled
- **WHEN** only `secrets.auth.token` is supplied and `plugins.agentic-tools.auth.enabled` is false
- **THEN** the render succeeds and the Secret holds no plugin token key

#### Scenario: A plugin token key name is already another key of the Secret
- **WHEN** authentication is on and `secrets.pluginServerToken.keyName` or `secrets.pluginWorkerToken.keyName` equals the other one, or a key name of the Secret that another credential or reference uses
- **THEN** the render fails with a message that names the two values and the key and prints no token

#### Scenario: Authentication off and the chart still writes a supplied plugin token
- **WHEN** authentication is off or the plugin is disabled, the chart owns the Secret and the key name of a supplied plugin token equals another key of the Secret
- **THEN** the render fails as above, so the Secret never holds one key twice; where the chart writes no plugin token (the operator owns the Secret, or neither plugin value is supplied) the same key name renders

#### Scenario: The environment entry and `tokenEnvVar` go together
- **WHEN** the chart is rendered with authentication on, and then with it off
- **THEN** for each of the server, the KB sync CronJob and its hook Job and the KB reconcile CronJob, the token environment entry and the `tokenEnvVar` field are both present in the first render and both absent in the second

#### Scenario: One token value, or two equal ones
- **WHEN** only `secrets.pluginServerToken.token` is supplied, or both values are equal
- **THEN** the render fails with a message that names the values to set

#### Scenario: A token value the plugin would refuse
- **WHEN** the chart owns the Secret with authentication enabled and a token value is whitespace only, shorter than 32 characters, or holds a character outside visible ASCII
- **THEN** the render fails with a message that names the value and does not print it, as the plugin would have refused to start with it

#### Scenario: A token value with a U+0085
- **WHEN** the chart owns the Secret with authentication enabled and a token value holds a U+0085 (NEL), at an edge or inside it (the chart's `trim` removes a U+0085 at an edge and the plugin's JavaScript `trim` does not, so the plugin would refuse a value that the trimmed checks accept)
- **THEN** the render fails with a message that names the value under the clause for a character that is not visible ASCII, and does not print it

#### Scenario: The plugin's own environment overrides the chart's
- **WHEN** `plugins.agentic-tools.env` names `AGENTIC_TOOLS_AUTH_DISABLED`, `AGENTIC_TOOLS_SERVER_TOKEN` or `AGENTIC_TOOLS_WORKER_TOKEN`, with authentication on or off, and for an external plugin (an `endpoint` and no `image`) as well
- **THEN** the render fails and the message points to `plugins.agentic-tools.auth.enabled` and the `secrets.*` values, lists each of the names once, and does not print an entry's value

#### Scenario: `env` or `envFrom` is not a list
- **WHEN** `plugins.agentic-tools` is enabled, with authentication on or off and with an image or an external endpoint, and `plugins.agentic-tools.env` or `plugins.agentic-tools.envFrom` is set to something that is neither null nor a list, such as `{}`, a map with keys, a string or a number
- **THEN** the render fails with a message that names the key and the kind of the value and says it must be a list or unset, and does not print the value

#### Scenario: The message for a value that is not a list gives a fix that works on a stored value
- **WHEN** the render fails because `plugins.agentic-tools.env` or `plugins.agentic-tools.envFrom` is not a list, including a value that the release stores (a release of an earlier chart installed with `env: {}` and upgraded with `--reuse-values`, where deleting the key, setting it to `null` with `--set-json` or in a values file, and `--reset-then-reuse-values` do not drop the stored value, and a plain `helm upgrade` with no values flag reuses the stored value and is refused as well)
- **THEN** the message names one key at a time (`env` before `envFrom`), does not tell the operator to remove the key, says that `<key>: []` is an empty list and is accepted, says that on an upgrade with `--reuse-values` a stored value is not dropped by deleting the key or by setting it to null, and gives `--set-json 'plugins.agentic-tools.<key>=[]'`, with `<key>` the key the message is about (`env` or `envFrom`) and the value still not printed

#### Scenario: An `env` entry is not a map with a string name
- **WHEN** `plugins.agentic-tools` is enabled, with authentication on or off and with an image or an external endpoint, and an entry of `plugins.agentic-tools.env` is a string, a nested list, a number, a boolean or null, or a map with no `name` (a `null` name or a capitalised `Name` counts as none), a `name` that is not a string, or an empty `name`
- **THEN** the render fails with a message that gives the position of the first such entry, counted from 0, and its kind, and does not print the entry's value, even when an earlier entry names a variable the chart owns

#### Scenario: Authentication switched off
- **WHEN** `plugins.agentic-tools.auth.enabled` is false
- **THEN** the plugin has `AGENTIC_TOOLS_AUTH_DISABLED=true` and no token env, and no workload has a `PLUGIN_AUTH_AGENTIC_TOOLS` entry or the key-name variable

#### Scenario: A release upgraded with reuse of its old values
- **WHEN** the chart is rendered with values that have no `plugins.agentic-tools.auth` key
- **THEN** authentication is on, as for the default

### Requirement: The chart limits which pods can reach the plugin
With the agentic-tools plugin deployed and `plugins.agentic-tools.networkPolicy.enabled` true (the default), the chart SHALL render a NetworkPolicy that selects the plugin's pods, declares only the Ingress policy type, and admits TCP connections to the plugin's port, and no other port, from pods in the release namespace that are the server (`app.kubernetes.io/component: server`), the KB sync pods (`kb-sync`), the KB reconcile pods (`kb-reconcile`) and the knowledge ingestion Job pods (`app: nlp-ms`, `component: knowledge-ingestion`). It SHALL render no egress rule. With `networkPolicy.enabled` false, or the plugin not deployed, it SHALL render no NetworkPolicy. The policy does not block the plugin's own node: a `hostNetwork` pod on that node can connect (observed with Calico v3.33.1, GitHub #694), and only the token stops it. The chart's values and notes SHALL say that a cluster network plugin that does not enforce NetworkPolicy ignores it, and that the bearer token is the control that applies either way.

#### Scenario: A default install
- **WHEN** the chart is rendered with default values
- **THEN** there is one NetworkPolicy for the plugin, with the four ingress sources, the plugin's port, and no egress rule

#### Scenario: A pod that is none of the four
- **WHEN** a pod on the pod network (not `hostNetwork`) in the release namespace that carries none of those labels connects to the plugin's port on a cluster that enforces NetworkPolicy
- **THEN** the connection does not reach the plugin

#### Scenario: Switched off
- **WHEN** `plugins.agentic-tools.networkPolicy.enabled` is false
- **THEN** no NetworkPolicy is rendered

#### Scenario: A port override
- **WHEN** `plugins.agentic-tools.port` is set to another valid port
- **THEN** the NetworkPolicy admits that port and not 8080

### Requirement: The worker token reaches only the knowledge base collection
While authentication is enforced, the plugin SHALL run a tool for the worker token only when the tool takes no collection (`knowledge_chunk`) or its `collection` argument is exactly the string `knowledge-base`. The allowed name SHALL be a constant in the plugin's code, not read from configuration or from the request. A call from the worker token to any other worker tool with a different, missing or non-string `collection` SHALL be answered with HTTP 403 and the same fixed body as a refused tool, and no tool code SHALL run. The plugin SHALL log each such denial with the caller class and the tool name, and SHALL NOT log the collection name or any other part of the request. The server token, and any caller while authentication is switched off, SHALL NOT be limited by collection.

#### Scenario: The worker token writes to another collection
- **WHEN** a client holding the worker token invokes `vector_delete`, `vector_update_payload`, `vector_store` or `collection_initialize` with `collection: "capabilities"`
- **THEN** the plugin answers 403 and the collection is unchanged

#### Scenario: The worker token reads another collection
- **WHEN** a client holding the worker token invokes `vector_query` or `vector_list` with a collection other than `knowledge-base`
- **THEN** the plugin answers 403 and returns no point of that collection

#### Scenario: A collection argument that is not the exact name
- **WHEN** a client holding the worker token invokes a collection tool with no `collection`, with a non-string one, or with a string that differs from `knowledge-base` in any character
- **THEN** the plugin answers 403

#### Scenario: The knowledge workers
- **WHEN** the ingest Job, the KB sync or the KB reconcile worker runs with the worker token
- **THEN** none of its calls is refused

#### Scenario: The server token on another collection
- **WHEN** a client holding the server token invokes a vector tool on any collection
- **THEN** the plugin runs it
