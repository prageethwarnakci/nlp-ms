## Owner decision (2026-12-18)

The owner answered the four questions this document asked:

1. **Option A** (D1): a chart value naming a certificate Secret and a CA bundle ConfigMap; cert-manager is documented only.
2. **TLS is off by default** (D2).
3. **The rollout window is accepted**, with new plugin tokens under new Secret key names set in the same upgrade (Migration Plan).
4. **The Job admission policy is widened** to let the ingestion Job mount that one named CA ConfigMap (D7).

With TLS off, an existing release renders and behaves exactly as before.

## Context

See `proposal.md` - Why. Line numbers were read at `4f7a00ce`.

- **One listener, plaintext.** The plugin starts `createServer` from `node:http` (`packages/agentic-tools/src/index.ts:17`, `:52`, `:58`). Its probes and its Service use that port (`charts/templates/plugin-deployment.yaml:100-113`, `:211`), and it runs one replica (`:48`).
- **The chart writes the URL in two helpers.** The server's plugin ConfigMap gets the short Service name (`charts/templates/_helpers.tpl:164`); KB sync, KB reconcile and the ingest Job get the `.svc.cluster.local` name (`:195`). Both are `http://`.
- **One client, four callers.** The server (`src/mcp/server-main.ts:110`) and the ingest, KB sync and KB reconcile workers (`src/jobs/knowledge-ingest-worker.ts:51`, `knowledge-git-sync-worker.ts:245`, `knowledge-reconcile-worker.ts:95`) all read `PluginManager.parsePluginConfig()` and call through `PluginClient`, which uses the global `fetch` (`src/core/plugin-client.ts:287`).
- **The parser drops unknown fields.** It returns only the fields it names (`src/core/plugin-manager.ts:106-128`), so a new one that is not added there is silently ignored.
- **The ingest Job is built in code** (`src/core/knowledge-ingestion-job.ts:85-99` for its plugin config, `:459-460` and `:510-532` for the corporate CA volume), and an admission policy restates it exactly: the plugin config as a literal string (`charts/templates/job-admission-policy.yaml:62`) and the volumes by list equality (`:73-81`, `:305`).
- **An `https://` plugin URL already works in part.** An external plugin (`endpoint`) may be `https://`; `fetch` then uses Node's default store plus `NODE_EXTRA_CA_CERTS`. That variable comes from `corporateCa`, which the server (`charts/templates/deployment.yaml:515`), KB sync (`kb-sync-cronjob.yaml:78`) and the ingest Job (`knowledge-ingestion-job.ts:243`) get, and **KB reconcile does not**: its pod mounts no volume (`kb-reconcile-cronjob.yaml:20`).
- **Who can read a key in the cluster.** The default Role and ClusterRole of the plugin's ServiceAccount grant no `secrets` (`charts/templates/role.yaml`, `clusterrole.yaml:29-50`). With `serviceAccount.wildcardClusterRole=true` it reads everything (`clusterrole.yaml:17-22`), a TLS key included.

### What TLS would and would not stop

| Position of the attacker | TLS with server verification |
|---|---|
| Reads packets between nodes, or on a node's pod interfaces without root on that node | Stops it |
| Answers in the plugin's place (a pod carrying the labels its Service selects, a redirected route) | Stops it: it has no private key |
| Root on a node that runs the plugin or a caller | Does not: process memory and mounted Secrets are readable |
| Can read the plugin's TLS Secret, or write the callers' CA bundle or plugin ConfigMap | Does not |
| Has taken over a caller | Does not: the caller holds the token |

NetworkPolicy (who may connect to the plugin) and the two tokens stay as they are. NetworkPolicy does neither of the first two.

## Goals / Non-Goals

**Goals:**
- An operator can have the token and the request encrypted, and have each caller prove it is talking to the plugin, on any cluster.
- A release that does not switch it on renders exactly as today.
- No silent plaintext: once the switch has rolled out, a wrong or missing certificate fails a call, it does not downgrade it.
- A routine certificate renewal needs no restart and no operator action.

**Non-Goals:**
- Client certificates (mTLS). The bearer tokens keep identifying the caller. (Archived `authenticate-plugin-execute-calls/design.md:43` set mTLS and transport encryption aside; the issue cites this as task 6.1, but task 6.1 in that change's `tasks.md` is its review step.)
- TLS from the plugin to Qdrant, from the server to IC-MS or ID-MS, or for user plugins that the chart deploys.
- Creating certificates or a CA in the chart.

## Decisions

### D1. Recommended: A. A certificate Secret and a CA bundle, supplied by the operator

| Option | For | Against |
|---|---|---|
| **A. Chart value naming a certificate Secret and a CA bundle** | Works on any cluster and with any issuer, cert-manager included. No new dependency. Callers verify the server, not only encrypt | Code in the plugin and the client, chart wiring for every caller, an admission policy change. The operator must supply and keep the CA bundle |
| B. A, plus the chart renders a cert-manager `Certificate` | The chart knows the DNS name, so the operator cannot get it wrong. Issue and renewal are automatic | Needs cert-manager's CRDs wherever it is used and in CI. The operator still has to supply the CA bundle (below), so it saves one object, not the hard part. Can be added later without breaking A |
| C. Service mesh with mutual TLS | No application code. Certificates and rotation are the mesh's. Authenticates both ends | The chart cannot install or assume one. Four findings below. Nothing tested |
| D. Documentation only (today) | No code, no new way to break a release | The token stays in plaintext and the server's identity is not checked |

**Why A over B:** cert-manager's documentation says not to use the `ca.crt` of a leaf Secret as an application's trust store (see Evidence), so the trust bundle is a separate, operator-owned object either way. A `Certificate` resource is then a few lines in the deployment guide.

**Why A over C:** C is a property of the cluster, not of this chart, and it needs more than switching a mesh on:
1. The ingest Job's pod may carry only the labels the admission policy lists and no annotation (`job-admission-policy.yaml:194-197`), so sidecar injection has to be switched on for the namespace (or the mesh be sidecar-less), which takes in the Qdrant, Postgres and Redis pods too unless each is opted out.
2. A classic sidecar keeps a Job from completing. The server waits for the ingest Job, so every ingest would fail. Native sidecars avoid this; Linkerd 2.20 enables them by default, and the Istio pages read do not state its default.
3. The chart's plugin NetworkPolicy admits only the plugin's port. Istio ambient needs 15008 and Linkerd 4143 admitted as well.
4. The mesh must be set to refuse plaintext, or an unmeshed caller still reaches the plugin in clear.

C stays a documented alternative for an operator who already runs a mesh.

**Also rejected:**
- *A certificate generated by the chart* (Helm `genCA`): `helm template` and Argo CD would make a new CA on every render (`lookup` returns nothing there), the key would sit in the release's manifests, and nothing renews it. The same reason rejected generated tokens (archived D13, question 3).
- *CNI encryption* (for example Cilium WireGuard) instead of TLS: worth running anyway, but Cilium does not encrypt traffic between pods on one node, and it does not tell a caller who answered.

### D2. Off by default

The chart cannot produce a trusted certificate without a new dependency (cert-manager) or D1's rejected generation. On by default would stop every install and upgrade that has not created the two objects, for a p3 finding that needs a position inside the cluster. Unlike tokens (`openssl rand`), certificates also need renewal by someone. Revisit if cert-manager becomes a prerequisite of the chart.

### D3. Values

```yaml
plugins:
  agentic-tools:
    tls:
      enabled: false            # true: the plugin serves HTTPS only and every caller verifies it
      secretName: ""            # kubernetes.io/tls Secret: tls.crt (leaf, then intermediates), tls.key
      caBundle:
        configMapName: ""       # ConfigMap with the CA certificate(s), PEM
        key: ca.crt
```

- The callers read a **ConfigMap**, never the Secret: a CA certificate is public, no caller ever mounts a private key, and the bundle can hold an old and a new CA at once.
- The certificate needs one DNS name, `<release>-<plugin>.<namespace>.svc.cluster.local` (for an external plugin, the host in `endpoint`), and the `serverAuth` usage. With TLS on, the server's plugin entry uses that name too (today the short one), so one name is enough. A developer who port-forwards to the plugin (`src/evaluation/run-tool-loop-iterations.ts:74-79`) adds `localhost`.
- For an **external** plugin (`endpoint`, no image) `secretName` is not used: the operator serves TLS, `endpoint` must be `https://`, and the bundle gives all four callers the private CA, KB reconcile included.

### D4. The plugin serves TLS instead of plaintext, on the same port

- `AGENTIC_TOOLS_TLS_CERT_FILE` and `AGENTIC_TOOLS_TLS_KEY_FILE` both set: `https.createServer` with the same request and `checkContinue` handlers. Neither set: today's listener. One without the other: exit non-zero without listening.
- At start the plugin also exits if a file cannot be read or parsed, the key does not match the certificate, or the leaf is expired or not yet valid. It already starts closed for tokens, and a pod that never becomes Ready keeps the old pod serving.
- The Secret is mounted as a directory (no `subPath`, which would never update).
- Probes get `scheme: HTTPS`. The kubelet does not verify the certificate, so **readiness says nothing about whether callers can**.
- The container and Service port are named `https` with TLS on. The number does not change, so the NetworkPolicy does not.

*Alternative: a second port for TLS while plaintext stays.* It allows a two-step switch with no failed calls, but it adds a port, a value and a state in which TLS looks on while the token still travels in clear, for an event an operator does once. Rejected; see the Human decision above.

*Alternative: stop every caller during the switch* (scale the server to zero, suspend the CronJobs). No token is sent in clear during the switch, but it is an outage with more steps, and it does nothing about tokens captured before it, so new tokens are still needed. Rejected.

### D5. Renewal is picked up without a restart

The plugin reads both files every 60 seconds and, when the content changed, applies them with `server.setSecureContext`. A pair that fails D4's checks is not applied: the plugin keeps the one it has and logs an error naming the reason. New connections get the new certificate; open ones keep the old (Evidence E4). At start and at each applied pair it logs the certificate's serial number and expiry, so an operator can tell what is being served. Under 14 days of validity left, it logs a warning once a day: a renewal that stopped is otherwise invisible, since probes stay green.

Polling, not `fs.watch`: the kubelet replaces a mounted Secret by swapping a symlink, and comparing content does not depend on how a watcher reports that. *Alternative:* roll the pod from a controller or by hand on each renewal; rejected, because a forgotten restart is an outage months later.

### D6. How a caller verifies

A plugin entry gains `caCertFile`, the path of the bundle:

```json
{"name":"agentic-tools","url":"https://<release>-agentic-tools.<ns>.svc.cluster.local:8080","caCertFile":"/etc/nlp-ms-plugin-ca/ca.crt","tokenEnvVar":"PLUGIN_AUTH_AGENTIC_TOOLS"}
```

- **Transport:** an entry with `caCertFile` is sent with `node:https` and `ca` set to the bundle; it returns a standard `Response`, so status handling, the credential rules and the answer walk stay one code path. An entry without it uses `fetch` as today.
- **What is trusted:** the bundle and nothing else (Evidence E5), with Node's host name check. A public or corporate CA cannot vouch for the plugin.
- **Read per request.** A replaced bundle is used by the next request; the agent pools connections by `ca`, so it opens a new one. No watcher, no restart.
- **Never downgrade:** `caCertFile` with an `http://` URL is a configuration error; a bundle that cannot be read or holds no certificate fails the request with a fixed message before anything is sent; a failed verification is never retried another way.
- **Redirects:** `node:https` follows none. A 3xx on a request that carried a token is reported as today's fixed transport error, so the existing scenario holds.
- **Errors must be readable.** Today's table of transport codes (`plugin-client.ts:75-91`) has no TLS code, so every verification failure would be logged `UNKNOWN`. Add `SELF_SIGNED_CERT_IN_CHAIN`, `DEPTH_ZERO_SELF_SIGNED_CERT`, `CERT_SIGNATURE_FAILURE`, `CERT_HAS_EXPIRED`, `CERT_NOT_YET_VALID`, `ERR_TLS_CERT_ALTNAME_INVALID` and `EPROTO`. **`UNABLE_TO_VERIFY_LEAF_SIGNATURE`, the most likely one, cannot be added as it is**: with the closing bracket of the message it makes 32 visible characters in a row, which the existing rule and its test forbid (`tests/unit/core/plugin-client.test.ts:1121`, `:1193-1215`). The table writes `TLS_LEAF_UNVERIFIED` for it.
- **Discovery** logs a warning for these codes and for an unusable bundle, as it does for 401 and 403 (`plugin-manager.ts:449`); otherwise a worker shows only `Required plugins failed to discover`.

*Alternatives:*
- `caCertEnvVar` (the issue's wording; the PEM in a variable): symmetrical with `tokenEnvVar` and needs no volume in the Job, but a variable is fixed at pod start, so a changed CA means restarting the server.
- `NODE_EXTRA_CA_CERTS`: takes one file, which `corporateCa` already uses; is not re-read (Evidence E2); and would trust the plugin's CA for every host, AI providers included.
- `tls.setDefaultCACertificates`: the same widening of trust, process-wide.
- An `undici` dispatcher on `fetch`: a new dependency of the server, tied to the `undici` inside Node.

### D7. What each caller gets

The bundle is mounted as a directory at `/etc/nlp-ms-plugin-ca/` (not under `/etc/nlp-ms`, itself a read-only ConfigMap mount: `deployment.yaml:213-215`). Volumes are not optional, so a missing ConfigMap holds the pod and names it.

| Caller | URL and `caCertFile` written by | Bundle reaches it by |
|---|---|---|
| Server | `nlp-ms.pluginsConfig` (`_helpers.tpl:152-182`) | volume in `deployment.yaml` |
| Ingest Job | builder (`knowledge-ingestion-job.ts:85-99`), from the server's `KNOWLEDGE_INGESTION_PLUGIN_URL` (`deployment.yaml:301`) and new `KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP` and `_CA_KEY` | volume the builder adds |
| KB sync CronJob and hook Job | `kb-sync-cronjob.yaml:16-24` | volume in `nlp-ms.kbSyncPodSpec` |
| KB reconcile CronJob | `kb-reconcile-cronjob.yaml:27-36` | the first volume of that pod |

**The admission policy** restates the two new variables: `caCertFile` inside the literal plugin config, in the builder's key order, and the volume and mount after the corporate CA's, in the builder's list order. It stays an exact match, so the plugin's ServiceAccount gains the right to mount that one ConfigMap, and no Secret. With TLS off the policy is unchanged.

### D8. What the chart refuses to render

With `tls.enabled=true`: no `caBundle.configMapName`; no `secretName` for a plugin the chart deploys; an external `endpoint` that is not `https://`; `AGENTIC_TOOLS_TLS_CERT_FILE` or `_KEY_FILE` in `plugins.agentic-tools.env`; `NLP_MS_PLUGINS_CONFIG`, `KNOWLEDGE_INGESTION_PLUGIN_URL`, `KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP` or `_CA_KEY` in `extraEnv`. The last group matters: the server reads `NLP_MS_PLUGINS_CONFIG` before the mounted file (`src/core/plugin-manager.ts:135-151`), and `charts/values.yaml:506` shows that override as an example, so an `http://` entry there would put the token back in clear with TLS apparently on. Another URL goes in `plugins.agentic-tools.endpoint`. Always: a `tls` that is not a map, an `enabled` that is not a boolean. An absent `tls` (`--reuse-values` from before) means off. Whether the objects exist, and whether the certificate fits the bundle, cannot be checked at render time.

### D9. Rotation

- **Leaf:** replace the Secret (cert-manager does). Nothing else to do (D5). The kubelet takes up to about a minute or two to update the mounted file.
- **CA, without failed calls:**
  1. Put the old and the new CA in the bundle.
  2. Wait until **every caller pod that has not finished** holds both: the server pods, and any ingest, KB sync or KB reconcile Job pod (`kubectl exec <pod> -- cat /etc/nlp-ms-plugin-ca/ca.crt`). The kubelet updates each pod's mount on its own, after a delay. A pod created later starts with both.
  3. Issue the leaf from the new CA.
  4. Confirm that the plugin **serves** it, on every plugin pod: its log names the serial it loaded (D5), and `openssl s_client` through a port-forward, with `-verify_return_error` and trusting only the new CA, exits 0 (E10).
  5. Only then remove the old CA.

  A new pair the plugin rejects is not served; the old one stays (D5). Keep both CAs, fix the Secret and repeat step 4. Removing the old CA before step 4 passes fails every call while the probes stay green.
- A **leaf without an authority key identifier fails a CA overlap** when both CAs have the same subject name (`CERT_SIGNATURE_FAILURE`, Evidence E6): the documented `openssl` recipe sets it, or names the new CA differently.
- **cert-manager recipe** (to be run before it is documented): a CA `Certificate` with a long `duration` (the default is 90 days) and `privateKey.rotationPolicy` set explicitly (`Never` keeps the key, so a renewed CA certificate still verifies under the old one until that expires, Evidence E7); a CA `Issuer`; a leaf `Certificate` writing `tls.secretName`; the CA certificate copied into the bundle ConfigMap, or distributed by trust-manager from a source of its own.

### D10. Tests an implementation needs (written first)

Test certificates are generated at test time with `openssl`: a committed key would trip secret scanners and expire. Node cannot create certificates, and a library for it would be a new dependency.

- **Plugin unit:** which listener starts for each combination of the two variables; refusal for unreadable, mismatched, expired and not-yet-valid material; `/health` and `/execute` over TLS, the 401 before `100 Continue` included; plaintext refused; reload applies a new pair and keeps the old one on a bad pair; the expiry warning.
- **Client unit**, against a real HTTPS server on loopback: success; against a plaintext listener, no `Authorization` bytes reach the wire; wrong CA, wrong name, expired; missing and empty bundle send nothing; `http://` with `caCertFile` refused; a replaced bundle is used by the next request; a bundle of two CAs accepts a leaf of either; 3xx not followed; timeout over the whole exchange; each TLS code written as a table literal and never `UNKNOWN`; the existing credential-leak routes repeated over this transport; a discovery warning.
- **Parser and Job builder unit:** `caCertFile` survives parsing and a wrong type throws; the Job has the config field, volume and mount when the variables are set and is byte-identical when not.
- **Render:** TLS off renders as before; TLS on gives all four callers `https`, the same name and the bundle, and only the plugin the key; probes `HTTPS`; every D8 refusal; builder and admission policy agree with TLS on, with and without `corporateCa`.
- **Integration**, one new CI job that installs in plaintext and switches TLS on as the Migration Plan says (afterwards the old tokens get 401, no old key name is referenced, and a Job from before the switch that is retried after it holds no new token): discovery, one ingest (the Job under the admission policy), one KB reconcile run, plaintext and wrong-CA calls refused, a replaced leaf served without a restart, a CA rotation in D9's order, with a caller pod already running when the bundle changes and a rejected pair in the middle (calls keep succeeding), then `helm upgrade` to off and a call over HTTP. Plaintext installs stay covered by the existing jobs. For an external `endpoint`, render tests cover the callers; the external service's side is the operator's and is not tested here. Existing tests that build `http://` plugin URLs need the URL from one helper.

## Risks / Trade-offs

- [The certificate or bundle is wrong, `helm upgrade --wait` still succeeds: probes do not verify and the server's readiness does not depend on the plugin] → the discovery warning names the code (D6); NOTES and the guide say to check the server's log and run one ingest; the server stops looking after 10 minutes (`plugin-manager.ts:36`), so restart it after a late fix.
- [Renewal stops and the certificate expires; every call fails while the pod looks healthy] → the daily warning (D5), and a restart of the plugin then fails loudly (D4).
- [The CA is replaced without overlap, cert-manager renewing a CA with a new key included] → the recipe sets `duration` and `rotationPolicy` (D9); the bundle is separate, so overlap is always possible.
- [The rollout window of switching on or off] → documented; calls fail and are re-run, and the new tokens of the same upgrade revoke one sent in clear (Migration Plan).
- [Two transport paths in the client drift apart] → the transport returns a `Response`; the credential tests run against both.
- [The bundle ConfigMap is writable by someone who should not redirect the callers] → that person can already change workloads' configuration in the namespace; the plugin's ServiceAccount cannot write ConfigMaps.
- [`wildcardClusterRole=true` lets the server credential read the TLS key through `kubectl_get_resource_json`] → documented; that setting already exposes every Secret, the tokens included.
- [A certificate error is read as a plugin outage] → the codes and the troubleshooting entry.

## Migration Plan

**Switch on, a plugin the chart deploys** (one upgrade, which also replaces both tokens):
1. Create the certificate Secret and the bundle ConfigMap.
2. Make two new tokens under **new key names** (`secrets.pluginServerToken.keyName`, `secrets.pluginWorkerToken.keyName`). When you own the token Secret, add the new keys to it and leave the old ones in place.
3. `helm upgrade --wait` with `tls.enabled=true` and the new key names, plus the new values when the chart owns the Secret. Check the server's log and run one ingest.
4. When you own the Secret, delete the old keys once you will not roll back. A chart-owned Secret loses them in step 3 (`charts/templates/secret.yaml:22-25`).

Why new names: every pod or Job spec made before the upgrade names the old keys, so none of them can read a new token, a retried or suspended ingest Job included, and there is nothing to wait for. A caller's token reference is optional (`charts/templates/_helpers.tpl:739-757`, `src/core/knowledge-ingestion-job.ts:149-153`), so once an old key is deleted such a pod starts and fails without sending a token. Only specs that speak TLS name the new keys, and a TLS caller puts no token on the wire to a plaintext listener (E8). The old tokens stop being accepted when the old plugin pod goes. Rotating in place instead would let an old `http` Job that starts later read the new token and send it in clear. A release with `auth.enabled=false` has no tokens to replace.

- **Window.** Until the rollout ends, an old server pod speaks `http` to the new plugin, or a new one `https` to the old, and the call fails; re-run the ingest. An ingest Job from an old server pod also has the old shape, which the new policy refuses.
- **A failed call is not an unsent token.** The old `http` caller writes its `Authorization` header before it learns that the listener wants TLS (Evidence E8). That is no worse than before the upgrade, and the new tokens revoke what was exposed. The other direction sends nothing: a TLS caller's handshake fails first, so the new pods never put a token on the wire in clear.
- **Order matters.** With the Secret but no bundle, the new plugin replaces the old one while the new server pod waits for its ConfigMap, so the old server cannot call it until the ConfigMap exists.
- **A missing Secret** leaves the new plugin pod in `ContainerCreating` while the old one serves; new server pods fail their calls until it starts.

**Switch off or roll back** (a plugin the chart deploys): `tls.enabled=false`, or `helm rollback`. Listener, URLs, volumes and policy move together, with the same window. The Secret and ConfigMap are the operator's and stay. From then on the tokens travel in clear again (during the window, plaintext callers already send them to the TLS listener), so set new ones when TLS goes back on. `helm rollback` to a revision from before the switch also goes back to the old key names and, when the chart owns the Secret, **to the old, exposed values**: replace them afterwards. When you own the Secret and have deleted the old keys, add them again, with new values, before such a rollback, or the plugin pod of that revision waits for them.

**An external plugin** (`endpoint`). The chart changes only the callers. The listener and the accepted tokens are the operator's, and nothing in the chart can check or revoke them. The supported sequence:
1. Offer TLS at a **new** `https://` URL that accepts **only the new tokens**, while the old URL keeps serving the old ones.
2. `helm upgrade --wait` with `tls.enabled=true`, `endpoint` set to the new URL, the bundle and the new key names (and values, as above). Callers already running keep the old URL until they are replaced. Calls can still fail during the rollout, as above: the new admission policy refuses an old-shaped ingest Job.
3. After the rollout and a successful ingest, **retire the old listener, or remove the old tokens from it**. This is what revokes them: until then the exposed tokens are still accepted. An old Job that runs afterwards fails.

A service that cannot offer two URLs with separate tokens changes over in one step, with calls failing until both sides are done; afterwards it must accept neither plaintext nor the old tokens. To switch off, first offer a plaintext URL again with tokens set for it, then upgrade with `tls.enabled=false`, that URL and those key names. Prefer this to `helm rollback`, which brings back the old URL, the old key names and, for a chart-owned Secret, the exposed values.

**Version skew.** A plugin image from before TLS under a chart with TLS on never passes its HTTPS probe, so the rollout stalls with the old plugin serving. A server image from before drops `caCertFile` and verifies against Node's default store: calls fail, none goes in plaintext.

**With TLS off** an upgrade renders nothing new.

## Evidence

Run for this design on 2026-12-18 with `node:24-alpine` (v24.24.0), no network, throwaway EC certificates:

| | Ran | Saw |
|---|---|---|
| E1 | `fetch` to a server signed by a private CA | `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |
| E2 | `NODE_EXTRA_CA_CERTS`, then the file and the server moved to another CA, same process | 200, then `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |
| E3 | `https.request` with `ca`: right CA / wrong CA / name not in the certificate / expired leaf / server is plain HTTP | 200 / `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `ERR_TLS_CERT_ALTNAME_INVALID` / `CERT_HAS_EXPIRED` / `EPROTO` |
| E4 | `setSecureContext` with a new leaf, then a pooled and a new connection; `Agent.getName` for two `ca` values | old serial, new serial; a mismatched key throws; the two pool keys differ |
| E5 | `ca` set to CA B in a process whose `NODE_EXTRA_CA_CERTS` holds CA A, server signed by A | refused |
| E6 | Bundle with old and new CA of one subject name; leaf from the new CA with and without an authority key identifier | 200 with; `CERT_SIGNATURE_FAILURE` without |
| E7 | `openssl verify` (4.1.1) of a leaf from a CA certificate renewed with the same key, against the old certificate | OK; with a new key, fails |
| E8 | A TCP tap between caller and listener, both directions of a mismatch, request carrying a bearer header | `fetch` over `http` to a TLS listener: the token is readable in the captured bytes. `https` to a plaintext listener: only a TLS handshake is sent (`EPROTO`), no token |
| E9 | `helm template` (3.20.2) of the chart as it is today, KB sync on, with new token key names | All eight token references use the new names and none the old; a chart-owned Secret renders only the new keys |
| E10 | `openssl s_client -verify_return_error` (4.1.1) against a Node server holding a leaf of the new CA | exit 0 trusting only the new CA, 1 trusting only the old |

Third-party documentation, read on 2026-12-18:

- Kubernetes probes: the gRPC TLS probe "does not verify the server certificate. This matches the behavior of HTTPS probes." <https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/>
- Kubernetes Secrets: a `subPath` mount "does not receive automated Secret updates". <https://kubernetes.io/docs/concepts/configuration/secret/>
- cert-manager: "DO NOT directly mount the `ca.crt` value into the application's trust store"; default `spec.duration` 90 days; `rotationPolicy` defaults to `Always` from 1.18 according to a note on the page, while its table still says `Never`. <https://cert-manager.io/docs/usage/certificate/>
- Istio ambient and NetworkPolicy, port 15008 <https://istio.io/latest/docs/ambient/usage/networkpolicy/>; sidecars and Jobs <https://istio.io/latest/blog/2023/native-sidecars/>
- Linkerd, port 4143 and NetworkPolicy <https://linkerd.io/docs/common-errors/network-policy/>; native sidecars <https://linkerd.io/docs/features/native-sidecars/>
- Cilium WireGuard, same-node traffic <https://docs.cilium.io/en/stable/security/network/encryption-wireguard/>

**Not verified:** nothing was run on a cluster; no mesh, cert-manager or trust-manager was installed; whether cert-manager's leaves carry an authority key identifier; the kubelet's probe behaviour beyond the quoted sentence; no packet was captured, so which positions can read pod traffic depends on the CNI; how long a ConfigMap change takes to reach a running pod.

## Open Questions

- Should the chart render the `Certificate` itself (option B)? It can be added later without changing anything here.
