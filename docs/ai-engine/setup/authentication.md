---
sidebar_position: 3
---

# Authentication

**Control access to your nlp-ms Engine with a shared static token, or with a token per caller.**

## Overview

**What it does**: Authenticates users before they can access any nlp-ms tools, via a shared Bearer token (`NLP_MS_AUTH_TOKEN`) or, where you configure [named callers](#named-callers), a token per caller. A server with no token refuses every request unless authentication is switched off.

**Use when**: You're deploying the AI Engine and need to understand how authentication works or configure it for your team.

## Static Token

`NLP_MS_AUTH_TOKEN` is what clients present, as `Authorization: Bearer <token>`, on every REST and MCP request. The chart reads it from the key `auth-token` of the Secret `nlp-ms-secrets`. All users sharing this token get anonymous identity — there's no individual user tracking. To tell callers apart, configure [named callers](#named-callers).

**Option A — via Helm values** (chart creates the secret):

```yaml
secrets:
  auth:
    token: "your-shared-token"
```

**Option B — create the secret yourself:**

```bash
printf %s "$NLP_MS_AUTH_TOKEN" | kubectl create secret generic nlp-ms-secrets \
  --from-file=auth-token=/dev/stdin \
  -n nlp-ms
```

The token comes in on standard input. `--from-literal=auth-token="$NLP_MS_AUTH_TOKEN"` would put it in `kubectl`'s arguments, which other users on the same host can read with `ps` while it runs. Do the same for the Helm values in Option A: pass them with `-f <(printf ...)`, not `--set secrets.auth.token=...` (see [Step 2 of the deployment guide](deployment.md#step-2-install-the-server)).

**The plugin needs two more tokens (GitHub issue #619).** `NLP_MS_AUTH_TOKEN` is what clients present to the server. The built-in `agentic-tools` plugin has its own two, `plugin-server-token` and `plugin-worker-token`, in the same Secret. With Option A the chart creates that Secret, and `secrets.auth.token` alone now fails the render: also set `secrets.pluginServerToken.token` and `secrets.pluginWorkerToken.token`, two different values. With Option B, add both keys to the Secret before the install, or the plugin pod does not start. See [Plugin authentication](deployment.md#plugin-authentication). The plugin's tokens travel over plain HTTP inside the cluster unless you switch TLS on: see [TLS between the plugin and its callers](deployment.md#tls-between-the-plugin-and-its-callers).

See [MCP Client Setup](/docs/mcp) for client configuration.

## A server with no token refuses requests

**Breaking change (GitHub issue #806).** Before it, a server whose `NLP_MS_AUTH_TOKEN` was unset or empty served every request without authentication. Now it answers 401 to every request that needs authentication, unless you switch authentication off.

| `NLP_MS_AUTH_TOKEN` | `NLP_MS_AUTH_DISABLED` | What the server does | What it logs at start |
|---------------------|------------------------|----------------------|-----------------------|
| Set | Anything | Requires the token | `INFO`, and a `WARN` when the switch is `true` (it is ignored) |
| Unset or empty | `true` | Serves every request | `WARN` |
| Unset or empty | Unset, or anything but the lowercase `true` | Answers 401 to every request that needs authentication | `ERROR` |

The log lines of a server started in each state (the built server run on the host):

```
ERROR [MCPServer] NLP_MS_AUTH_TOKEN is not set: every request that needs authentication is refused with 401. Set NLP_MS_AUTH_TOKEN, or NLP_MS_AUTH_DISABLED=true to run without authentication.
```
```
WARN [MCPServer] AUTHENTICATION IS DISABLED (NLP_MS_AUTH_DISABLED=true): any caller that can reach this port can use every REST route and MCP tool, dispatch included
```
```
INFO [MCPServer] Authentication: bearer token required (NLP_MS_AUTH_TOKEN)
WARN [MCPServer] NLP_MS_AUTH_DISABLED=true is ignored: NLP_MS_AUTH_TOKEN is set, so the token is required
```

With no token and no switch, `GET /api/v1/tools` answers 401 with:

```json
{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication is not configured. Set NLP_MS_AUTH_TOKEN in your deployment."}}
```

Three kinds of request are public in every row: `GET /healthz` (the liveness and readiness probes), any `OPTIONS` request, and `GET` or `HEAD` of the OpenAPI document at `/api/v1/openapi`. So a release with no token still becomes Ready: look at the log, not at the pod status. Everything else is refused, the `/intentManagement/v5` proxy and MCP `initialize` included.

### Running without authentication

Only where nobody who should not use the server can reach it, such as a throwaway local cluster. Anyone who reaches the port can then use every tool, dispatch included, with the server's own IC-MS and ID-MS credentials.

- **Helm chart:** `auth.enabled: false` (`--set auth.enabled=false`). The server gets `NLP_MS_AUTH_DISABLED=true` and no `NLP_MS_AUTH_TOKEN`, even when `secrets.auth.token` is set. The value must be `true` or `false`; a string such as `"false"` fails the render.
- **Outside the chart** (`docker run`, `npm run start:mcp`, `npm run test:integration:server`, Compose): set `NLP_MS_AUTH_DISABLED=true` and leave `NLP_MS_AUTH_TOKEN` unset. A token that is set is required whatever the switch says.

The plugin's authentication is separate and has its own switch: see [Plugin authentication](deployment.md#plugin-authentication).

### Upgrading a release

A release that has a token behaves as before. A release without one answers 401 after the upgrade. To see which yours is, list the keys of the Secret with their sizes (no value is printed):

```bash
kubectl --namespace nlp-ms describe secret nlp-ms-secrets
```

If `auth-token` is missing or has 0 bytes, either set a token (the two options under [Static Token](#static-token), then restart the server) or set `auth.enabled=false`.

The switch and the refusal come from the server image and `auth.enabled` from the chart, so upgrade them together:

- **New image under an older chart:** the chart has no `auth.enabled`. To keep a release open, add `extraEnv: [{name: NLP_MS_AUTH_DISABLED, value: "true"}]` before you upgrade the image.
- **Older image under the new chart:** an image from before this change still serves requests without a token when it has none, whatever `auth.enabled` says.

## Named callers

Give each person or program its own token. The server then knows who is calling: `GET /api/v1/version` and the `version` tool report the identity, and the audit trail records who resolved and who dispatched (GitHub issue #405). Without a callers file nothing here applies, and the shared token works as described above.

With named callers, `override: true`, writes through the IC-MS/ID-MS proxy and changes to the knowledge base are limited to the callers you give a role ([What each role allows](#what-each-role-allows)). An [MCP session](#mcp-sessions-belong-to-their-caller) also serves only the caller that opened it. Everything else is open to every authenticated caller.

**A single-token deployment is unrestricted.** Without a callers file there is one caller: every holder of `NLP_MS_AUTH_TOKEN` can send `override: true` and change the knowledge base, and, where [proxy writes](deployment.md#writes-through-the-ic-ms-and-id-ms-proxy) are on, write through the proxy with no confirmation and no audit row. Anyone who holds that token and knows an MCP session id can also use or end that session. To limit any of this, configure named callers.

### What each role allows

| Role | Allows | A caller without it gets |
|------|--------|--------------------------|
| `override-approver` | `dispatchIntent` with `override: true`, over REST and MCP, dry runs included | A dispatch result with `status: "rejected"` and `OVERRIDE_NOT_ALLOWED` |
| `proxy-writer` | `PUT`, `POST` and `DELETE` on `/intentManagement/v5/*`, and any proxy request that asks for `PATCH` with `X-HTTP-Method-Override` | HTTP 403 `FORBIDDEN` |
| `knowledge-writer` | Changing the knowledge base: `manageKnowledge` `ingest`, `deleteByUri`, `deleteAll` and `rollback`, and `POST`, `PUT` and `DELETE /api/v1/knowledge`, `DELETE /api/v1/knowledge/source/{sourceIdentifier}`, `POST /api/v1/knowledge/rollback` and `POST /api/v1/knowledge/source/{sourceIdentifier}/reingest` | HTTP 403 `FORBIDDEN` over REST, a tool result with `isError: true` over MCP |

Reading, searching, resolving, asking and dispatching without `override` need no role. The role is checked on every call against the caller who sends it, so a confirmation token or a resolve result from a caller who has the role gives nobody else the right to override.

A caller without `override-approver` who posts `override: true` to `/api/v1/nlp/dispatches` gets HTTP 200 with this in `data.result`, and nothing is sent. The audit row has `override_accepted: false` and the caller's `caller_id`:

```json
{"status": "rejected", "error": {"code": "OVERRIDE_NOT_ALLOWED", "message": "Cannot override: override:true needs the role override-approver, which the caller does not have."}}
```

A caller without `proxy-writer` who sends `DELETE /intentManagement/v5/intent/{id}` gets HTTP 403, whether or not proxy writes are on:

```json
{"success":false,"error":{"code":"FORBIDDEN","message":"This request needs the role proxy-writer, which the caller does not have."}}
```

A caller without `knowledge-writer` who sends `POST /api/v1/knowledge` gets HTTP 403, and nothing is chunked, embedded, stored or deleted:

```json
{"success":false,"error":{"code":"FORBIDDEN","message":"This request needs the role knowledge-writer, which the caller does not have."}}
```

The knowledge base holds the specification catalogue that dispatch trusts, so this role keeps the right to define it apart from the right to dispatch. It covers the server's API only: the knowledge sync jobs and the ingest workers call the plugin, not the server, so who can push to a synced repository, holds the plugin's worker token or reaches Qdrant can still change the knowledge base.

**The role does not turn proxy writes on.** A proxy write needs the role and the chart value `intent.dispatch.allowProxyWrites` (`IMS_PROXY_WRITES_ENABLED`): while that is off, a caller with `proxy-writer` still gets 403 `PROXY_WRITES_DISABLED`. A forwarded write still has no confirmation and no audit row; the server's log is its record.

The server logs each refusal, each forwarded proxy write and each change to the knowledge base with the caller:

```
WARN [MCPServer] Override rejected: the caller lacks the role {"requestId":"disp_1797651532391_35d2aa30-44b5-4c3f-8403-d140e6a1965e","caller":"bob","tool":"dispatchIntent","role":"override-approver"}
WARN [MCPServer] Access refused {"requestId":"rest_1797651532414_3c9b7864-1565-4fca-91ae-2f39c06d64b5","caller":"bob","route":"DELETE:/intentManagement/v5/intent/:id","role":"proxy-writer"}
WARN [MCPServer] Access refused {"requestId":"rest_1797652811408_79621214-43a7-4858-9e8c-08024ed10b68","caller":"bob","route":"POST:/api/v1/knowledge","role":"knowledge-writer"}
WARN [MCPServer] Access refused {"caller":"bob","tool":"manageKnowledge","role":"knowledge-writer"}
INFO [MCPServer] Proxy write forwarded without dispatch checks {"requestId":"rest_1797651532969_766f07a9-16ec-44b1-8da9-435ef47b67fe","caller":"loader","method":"DELETE","route":"DELETE:/intentManagement/v5/intent/:id","resource":"/intentManagement/v5/intent"}
```

**A release that already has named callers** gets these limits with the upgrade, with no change of values. Give `override-approver`, `knowledge-writer` and `proxy-writer` to the callers that need them, the caller `shared-token` included (`callerAuth.sharedToken.roles`), before you upgrade: earlier versions accept the role names.

### Tokens and their hashes

Make one token per caller and give it to that caller only. The file holds its SHA-256, never the token:

```bash
ALICE_TOKEN=$(openssl rand -hex 32)
printf %s "$ALICE_TOKEN" | sha256sum | cut -d' ' -f1
```

Use `openssl rand -hex 32` rather than a phrase: a hash of a guessable token can be tested offline by anyone who reads the file.

### The callers file

```json
{
  "callers": [
    { "id": "alice", "tokenSha256": ["<64 hex characters>"], "roles": ["override-approver"] },
    { "id": "kb-loader", "tokenSha256": ["<64 hex characters>"] }
  ]
}
```

| Key | Rule |
|-----|------|
| `id` | `^[a-z0-9][a-z0-9._-]{0,62}$`, used once, and not `shared-token` or `anonymous` |
| `tokenSha256` | At least one SHA-256, as 64 hex characters. List two while you replace a token. A hash belongs to one caller and is not the hash of the shared token or of the empty string |
| `roles` | Optional: any of `override-approver`, `knowledge-writer`, `proxy-writer` |

No other key is accepted. There must be at least one caller.

**The server does not start** on a file it cannot read or parse, or that breaks a rule. It does not fall back to the shared token. The message names the entry and the rule, never a hash:

```
Failed to start nlp-ms MCP server: CallerConfigError: callers[0] (id "alice"): "roles" must be a list of the roles override-approver, knowledge-writer, proxy-writer.
```

### The shared token beside named callers

`NLP_MS_AUTH_TOKEN` stays required: the server does not start with a callers file and no shared token, with `NLP_MS_AUTH_DISABLED=true` too, and it never serves without authentication while a callers file is set. The token is then the caller `shared-token`, with no role unless you give it some. You can switch its use off.

```
Failed to start nlp-ms MCP server: CallerConfigError: NLP_MS_CALLERS_FILE is set, but NLP_MS_AUTH_TOKEN is unset or empty. A callers file needs the shared token, with NLP_MS_AUTH_DISABLED=true too; NLP_MS_SHARED_TOKEN_ENABLED=false switches its use off.
```

### Switching it on

1. Upgrade the release to a version with named callers, with your values unchanged. An older server image ignores the callers file and accepts the shared token only, whatever the values below say.
2. Write `callers.json` and put it in a Secret you own. Give `override-approver` to whoever may override, `knowledge-writer` to whatever changes the knowledge base through the server, and `proxy-writer` to whatever writes through the proxy (keep `intent.dispatch.allowProxyWrites: true` for it):

```bash
kubectl --namespace nlp-ms create secret generic nlp-ms-callers --from-file=callers.json=callers.json
```

3. Point the chart at it:

```bash
helm upgrade nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  --namespace nlp-ms --reuse-values \
  --set callerAuth.existingSecret=nlp-ms-callers \
  --wait
```

While the upgrade rolls out, a pod from before it answers 401 to a named token. A new pod refuses a session id that it did not sign and does not hold, so an MCP client that had a session open starts a new one once. With more than one replica, the Secret `secrets.name` must also hold the dispatch token secret: see [MCP sessions belong to their caller](#mcp-sessions-belong-to-their-caller).

| Chart value | Default | What it does |
|-------------|---------|--------------|
| `callerAuth.existingSecret` | `""` | The Secret that holds the callers file. Empty: no named callers |
| `callerAuth.key` | `callers.json` | The key of the file in that Secret |
| `callerAuth.sharedToken.enabled` | `true` | `false`: the shared token is refused, and only the callers in the file get in |
| `callerAuth.sharedToken.roles` | `[]` | Roles for the caller `shared-token` |

The chart fails the render on a `callerAuth.sharedToken` value changed without `existingSecret`, an unknown role, `auth.enabled: false` together with a callers Secret, or an `extraEnv` entry that names one of the variables it sets.

**Outside the chart**, set `NLP_MS_CALLERS_FILE` to the path of the file, and if needed `NLP_MS_SHARED_TOKEN_ENABLED` (`true` or `false`) and `NLP_MS_SHARED_TOKEN_ROLES` (a comma-separated list). Either of the last two without a callers file stops the server from starting.

### What you see

The server logs one line at start, with a digest of the file it loaded:

```
INFO [MCPServer] Authentication: named callers (NLP_MS_CALLERS_FILE) {"callers":1,"fileDigest":"35c07284d59b","sharedTokenEnabled":true,"sharedTokenRoles":[]}
```

`GET /api/v1/version` then reports, in `data.result.identity`, for the named caller and for the shared token:

```json
{"userId": "alice", "groups": [], "source": "token", "roles": ["override-approver"]}
{"userId": "shared-token", "groups": [], "source": "token", "roles": []}
```

A token that matches nobody gets 401:

```json
{"success":false,"error":{"code":"UNAUTHORIZED","message":"Invalid authentication token."}}
```

The audit rows of `resolutions` and `dispatches`, and the audit query responses, carry `caller_id`: the caller's `id`, `shared-token`, or `anonymous` where no named callers are configured. It is empty on rows written before the column existed. Every authenticated caller may read the audit trail, so every caller can see these names. The column comes with database migration 006, which the chart runs after the upgrade. Until it has run, rows are written without `caller_id` and the server logs once that migration 006 is not applied.

### MCP sessions belong to their caller

With named callers, an MCP session serves only the caller that sent its `initialize` (GitHub issue #436). The session id is `<uuid>.<signature>`, 80 characters, with the signature made over the uuid and the caller's `id`. Another caller that sends the full id is answered as for an id nobody holds: 404 for a request, a notification such as a cancellation, or a `DELETE`, and 405 for a `GET`. With more than one replica there is one difference: a pod that does not hold the session answers every `DELETE` with 405, the owner's too, so a refused `DELETE` gets 404 or 405 depending on the pod that receives it. The session is not touched either way. From the pod that holds it, or from a single replica, a refused `DELETE` gets:

```json
{"success":false,"error":{"code":"SESSION_NOT_FOUND","message":"Session not found"}}
```

The server logs a short reference to the id, never the id, and the caller:

```
WARN [MCPServer] MCP session refused: its id was not issued to this caller {"sessionRef":"fffa682b7d90","caller":"bob"}
```

- A session is bound to the caller's `id`, not to a token: replacing a caller's token keeps its sessions.
- Everyone who holds the shared token is one caller, `shared-token`, and they can act on each other's sessions.
- **A single-token deployment is not restricted.** Without a callers file, ids are plain UUIDs, and anyone who holds the token and knows a session id can use that session, cancel its calls or end it.

**The signing key** is derived from `DISPATCH_TOKEN_SECRET` (on the chart, the key `secrets.dispatchToken.keyName` of the Secret `secrets.name`), so every replica can check an id another one issued. Without that secret each process makes a random key, which is enough for one pod: its sessions end with it. With `MCP_STATELESS_FALLBACK=true`, which the chart sets above one replica, the server does not start without the secret, and the chart then makes the Secret key required:

```
Failed to start nlp-ms MCP server: CallerConfigError: NLP_MS_CALLERS_FILE is set and MCP_STATELESS_FALLBACK is true, but DISPATCH_TOKEN_SECRET is unset or empty. Every replica needs that secret to check the MCP session ids another one issued.
```

**Changing the secret ends every session.** After the pods restart with the new value, an id issued before is answered 404, and the client sends `initialize` again. While they restart one by one, a request can reach a pod that has the other key and get the same 404.

### Every change needs a restart

The server reads the file once, when it starts. Adding, removing or re-keying a caller takes effect only after a restart, so **a token you removed keeps working until then**:

```bash
kubectl --namespace nlp-ms rollout restart deployment/nlp-ms
```

While the file on disk differs from the loaded one, the server warns about it (it looks every 30 seconds, and Kubernetes itself takes a while to update a mounted Secret). The warning says whether the new file would be refused:

```
WARN [MCPServer] The callers file differs from the one loaded at start. The loaded callers stay in force: restart the server to apply the file. {"loadedDigest":"35c07284d59b","invalid":"callers[0] (id \"alice\"): \"roles\" must be a list of the roles override-approver, knowledge-writer, proxy-writer."}
```

With [Reloader](https://github.com/stakater/Reloader) installed, the chart value `annotations: {reloader.stakater.com/auto: "true"}` is meant to do the restart for you; that was not tested with the callers Secret.

### Switching it off

Give up named callers, and every `callerAuth` value with them:

```bash
helm upgrade nlp-ms oci://ghcr.io/prageethwarnak/nlp-ms/charts/nlp-ms:$NLP_MS_VERSION \
  --namespace nlp-ms --reuse-values \
  --set callerAuth.existingSecret="" \
  --set callerAuth.sharedToken.enabled=true \
  --set-json 'callerAuth.sharedToken.roles=[]' \
  --wait
```

The server is then in single-token mode again: the named tokens are refused and the shared token is `anonymous`. MCP sessions start again, with plain UUIDs that no longer belong to a caller. Delete the Secret when you no longer want the file. To retire the shared token instead, set `callerAuth.sharedToken.enabled=false` or give `auth-token` a new value; do not delete the key.

## See Also

- **[Deployment Guide](deployment.md)** — Install the AI Engine
- **[MCP Client Setup](/docs/mcp)** — Connect your MCP client with the static token
