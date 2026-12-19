## Context

One handler, `handleProxyToIms` (`src/interfaces/rest-api.ts`), serves all eleven proxy route entries. It sends the request's
own method upstream, or `PATCH` when `X-HTTP-Method-Override: PATCH` is present. Bearer authentication runs before the router
(`src/interfaces/mcp.ts`), and the proxy has no other check.

The per-caller authentication design (branch `design/per-caller-authentication`, change `add-per-caller-authentication`,
accepted by the owner, not implemented) adds a `proxy-writer` role for named-caller deployments. It changes nothing for a
single-token deployment, which is what #805 is about.

## Goals / Non-Goals

**Goals:** proxy writes are refused unless an operator turns them on; the refusal is controlled and contacts nothing; the proxy
`GET`s keep working; the later `proxy-writer` role can be added without undoing this.

**Non-Goals:** roles or caller identities; an audit row for a proxy write; removing the routes; the server that has no token
configured and serves everyone (#806).

## Decisions

**D1. A server setting read per request, off unless it says yes.** `IMS_PROXY_WRITES_ENABLED`, parsed by `parseBooleanEnv`
(`src/core/env-parse.ts`) with default `false`: `true`, `1` and `yes` (any case) turn writes on; unset, empty or anything else
leaves them off. The same vocabulary as the repository's other toggles.

**D2. The chart value is `intent.dispatch.allowProxyWrites`, default `false`.** The variable is rendered, as `"true"`, only when
the value is `true` (boolean or string). Anything else renders nothing, so a typo and a `--reuse-values` upgrade from a release
without the key both leave writes off. It sits beside `icMsBaseUrl` and `idMsBaseUrl`, whose comment already covers the proxy.
An operator can also set the variable through `extraEnv`; that is an explicit act too.

**D3. The rule goes by the method sent upstream.** Anything but `GET` is a write. This covers the eight write routes and a `GET`
route asked to send `PATCH`, and matches D5 of the per-caller design.

**D4. 403 `PROXY_WRITES_DISABLED`, decided before the upstream URL is looked at.** A refused write answers the same whether or
not IC-MS is configured. The message names both settings and `POST /api/v1/nlp/dispatches`.

**D5. The routes stay registered.** Removing them would answer 404 or 405, which does not tell the caller why, and the
per-caller design puts a role on the same routes.

**D6. Composition with `proxy-writer`.** The switch is a deployment-level gate inside the proxy handler; the role check that
design puts in `dispatchRoute` runs before the handler. A write needs both: the switch on, and, with named callers, the role.

**D7. Test setups turn it on where they deploy.** The integration runner passes the chart value. `start-local-server.sh` does
not set the variable: it can be pointed at a real IC-MS. The default refusal is tested against a real server started by that
script (`local-server-dispatch.test.ts`), with no switch set.

## Risks / Trade-offs

- [A client that writes through the proxy stops working on upgrade] → a `breaking` changelog fragment and the docs name the
  value to set and the gated route to use instead.
- [With the switch on, proxy writes still skip confirmation and the audit] → stated in `values.yaml` and the docs; each
  forwarded write is logged.
- [A refused `POST` or `PUT` still has its body read, up to the request body cap] → unchanged from every other authenticated
  route.

## Migration Plan

Upgrade; if something writes through the proxy, set `intent.dispatch.allowProxyWrites=true`. Rolling back restores the old
behaviour; nothing is stored.
