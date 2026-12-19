## Context

One handler authenticates REST and MCP requests before routing (`src/interfaces/mcp.ts`). It skips the public routes
(`OPTIONS`, `GET /healthz`, `GET`/`HEAD` of the OpenAPI document) and, on `main`, every request when `isAuthEnabled()` is
false, that is when `NLP_MS_AUTH_TOKEN` is unset or empty. `checkBearerAuth` already refuses that case
(`src/interfaces/bearer-auth.ts`); the handler never calls it then.

The per-caller authentication design (branch `design/per-caller-authentication`, change `add-per-caller-authentication`,
accepted by the owner, not implemented) names this as a separate change (decision D9). It adds no caller or role here.

## Goals / Non-Goals

**Goals:** a server with no token is closed, not open; running open is possible and explicit; the state is visible in the log;
a configured token behaves exactly as before.

**Non-Goals:** named callers, roles or signed session ids; a check of the token's strength; a change to which routes are
public; TLS between clients and the server.

## Decisions

**D1. Three states, read from the environment per request.**

| `NLP_MS_AUTH_TOKEN` | `NLP_MS_AUTH_DISABLED` | A request that needs authentication |
|---|---|---|
| not empty | anything | must carry the token, as before |
| unset or empty | exactly `true` | served without authentication |
| unset or empty | anything else | refused |

The switch is `true` and nothing else, as `AGENTIC_TOOLS_AUTH_DISABLED` of the plugin. **A configured token wins over the
switch**, which differs from the plugin, where the switch wins: the owner decision is that a configured token behaves as
today, and a leftover switch must not silently open a server that has a token. The server warns at start when both are set.

**D2. The refusal is the existing 401.** `UNAUTHORIZED`, with `checkBearerAuth`'s message `Authentication is not
configured. Set NLP_MS_AUTH_TOKEN in your deployment.` and the same `WWW-Authenticate` header as any other refusal. No new
error code or status, and no body is read before it. The server does not exit: the public routes answer, so the pod becomes
Ready and its log says why everything else is refused. (The plugin exits instead; the owner decision for the server is to
refuse requests.)

**D3. One line in the log at start**, from the MCP server: an error when every request is refused, a warning when
authentication is off, an information line when a token is required, and a further warning when the switch is ignored because
a token is set. No line holds a token.

**D4. The chart value is `auth.enabled`, default `true`**, the shape of `plugins.agentic-tools.auth.enabled`. `false` renders
`NLP_MS_AUTH_DISABLED: "true"` and no `NLP_MS_AUTH_TOKEN` entry, so a key left in the Secret does not keep authentication on.
It must be a boolean: a string is refused, so `"false"` is never read as either. An absent or `null` value is `true`, so a
`--reuse-values` upgrade from an earlier chart requires authentication. The chart does not refuse a render without a token:
the Secret is often the operator's and `extraEnv` can supply the token, so the chart cannot tell. `NOTES.txt` says what the
server does then. `extraEnv` can still set either variable.

**D5. Dev setup never switches authentication off by itself.** `nlp.nu setup` and `dev:deploy` already give the cluster a
token; `nlp.nu apply nlp-ms` now refuses a blank `--auth-token`. `test:integration:server` listens on every interface and can point
at a real IC-MS, so it refuses to start until the caller chooses a token or the switch.

**D6. The test harness.** The unit-test server helper and the unit files that build a server without a token set the switch.
The integration cluster already has a token. A new integration test installs releases of the chart in a namespace of its own
for the three states.

## Alternatives

| Alternative | Why not |
|---|---|
| Exit at start without a token, as the plugin does | The owner decision is to refuse requests; a crash loop also hides the public health and OpenAPI routes |
| Answer 503 when unconfigured | A new status and code for clients to handle; the existing refusal already says what is wrong |
| The switch wins over a configured token | A leftover environment variable would open a server that has a token |
| A render guard that demands `secrets.auth.token` | Cannot see an operator-owned Secret or `extraEnv`, and would refuse renders that work |

## Risks

- [A deployment that runs open stops serving after the upgrade] → Intended. The changelog fragment, the guides and the pull
  request say so and give both ways out; the start-up log names them.
- [A Secret without the `auth-token` key] → Same refusal, visible in the log at start.
- [An operator switches authentication off and forgets] → A warning at every start, and `NOTES.txt` after every install.
- [An older server image with the new chart and `auth.enabled=false`] → It ignores the switch and, with no token, serves open,
  which is what `false` asks for.
- [The new server image with an older chart] → No switch is rendered; a release without a token refuses. Set
  `NLP_MS_AUTH_DISABLED=true` through `extraEnv`, or upgrade the chart.

## Migration and rollback

Before upgrading, set a token (`secrets.auth.token`, or the `auth-token` key of the Secret) or set `auth.enabled=false`.
Rolling back the release restores the earlier behaviour. No data or stored object changes.
