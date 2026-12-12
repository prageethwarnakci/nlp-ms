# nlp-ms Architectural Map

## Scope

This map describes the current repository implementation. Source code, route
metadata, Helm templates, and package scripts are treated as the source of
truth; older upstream-oriented guides may describe capabilities that are not
present in this fork.

## Runtime entrypoints

| Entry point | Responsibility |
|---|---|
| `src/mcp/server.ts` | Node process entrypoint. Initializes tracing/telemetry, `NlpMs`, plugins, external MCP clients, and starts the HTTP MCP/REST server. |
| `src/interfaces/mcp.ts` | `MCPServer` implementation. Registers the five agent-facing MCP tools, shared REST tool adapters, authentication, and HTTP transport. |
| `src/interfaces/rest-api.ts` | REST request dispatch and handlers. Owns request parsing, auth/RBAC checks, legacy-route compatibility, and endpoint-specific orchestration. |
| `src/index.ts` | Library/package entrypoint. Re-exports core APIs and exposes package name/version. |
| `src/jobs/*.ts` | Kubernetes worker entrypoints for single-document knowledge ingestion and Git repository synchronisation. |

## Major module boundaries

```text
MCP client / REST client
          |
          v
src/mcp/server.ts + src/interfaces/mcp.ts
          |
          +--> src/interfaces/rest-api.ts
          |       +--> src/interfaces/routes/index.ts (route metadata/schemas)
          |       +--> src/interfaces/schemas/*
          |       +--> src/tools/* (tool handlers)
          |
          v
src/core/index.ts (NlpMs orchestration and shared services)
          |
          +--> AI providers / embeddings / tracing / telemetry
          +--> Kubernetes and external service clients
          +--> PluginManager / plugin registry
          +--> session, visualization, RBAC, and configuration services
          |
          v
packages/agentic-tools (separate plugin process/container)
          |
          +--> Kubernetes / Helm operations
          +--> Qdrant operations
```

### `src/core/`

Shared runtime services and domain infrastructure: AI provider abstraction,
embeddings, Qdrant-facing vector service wrappers, plugin discovery and
invocation, Kubernetes/Helm command execution, authentication/RBAC, tracing,
telemetry, and configuration. Session/visualization support is now limited to
what the `version` tool's optional external-dashboard link needs
(`core/visualization.ts`, `core/generic-session-manager.ts`) — the REST
session store and resource-sync pipeline were removed as out-of-scope for
this fork's NLP intent-resolution mission.

### `src/tools/`

User-facing domain operations. Current registered MCP tools are:

1. `version`
2. `manageKnowledge`
3. `askQueries`
4. `resolveIntent`
5. `dispatchIntent`

These are registered from one definition list in `src/interfaces/mcp.ts` and
are also exposed through the REST tool registry where appropriate. Plugin
tools are discovered dynamically and remain implementation dependencies rather
than additional built-in MCP tools.

`manageIntent`/`manageIntentSpecification` (direct, non-NLP-classified
get/list/delete/replace access to IC-MS/ID-MS by id) were removed 2026-07-13:
the target deployment model exposes IC-MS/ID-MS directly behind the same
gateway as nlp-ms, each with its own per-user auth, so a structured-passthrough
proxy inside nlp-ms added no value once that's in place — the shared
`IC_MS_BEARER_TOKEN`/`ID_MS_BEARER_TOKEN` env vars are test-only credentials,
not a real per-user RBAC boundary worth preserving. `dispatchIntent` was kept
because it executes an NLP-*derived* classification (from `resolveIntent`),
not caller-known structured params — a direct IC-MS/ID-MS call can't
substitute for it.

### `src/interfaces/`

The HTTP boundary. `src/interfaces/routes/index.ts` is the route metadata and
OpenAPI source of truth; `src/interfaces/rest-api.ts` contains the current
dispatch table and handler implementations. There is no generic
`/api/v1/tools/:toolName` catch-all — every tool has its own dedicated route.
The REST surface covers NLP intent endpoints, tool discovery/execution, the
knowledge base, and OpenAPI — scoped to this fork's NLP intent-resolution
mission. Resources/cluster, prompts (shared prompt library, both REST and the
native MCP `prompts` capability), sessions, Dex user management, and direct
(non-NLP) IC-MS/ID-MS intent management (`manageIntent`/
`manageIntentSpecification`) were removed as out-of-scope.

### `packages/agentic-tools/`

An independently built plugin image. The main server discovers it through
`PluginManager` and invokes its tools for Kubernetes, Helm, and Qdrant work.
The server can also discover externally configured MCP servers through
`McpClientManager`.

## Data and integration boundaries

| Boundary | Current role |
|---|---|
| Kubernetes API | Cluster/resource operations, usually through the agentic-tools plugin. |
| Qdrant | Vector collections for knowledge and other domain data. |
| IC-MS / ID-MS | Intent resolution and dispatch integrations through `src/clients/` and dispatch tools. |
| AI provider | Vercel AI SDK-backed model calls selected through provider configuration. |
| Embeddings provider | Default OpenAI embeddings, with configurable/custom provider support. |
| Dex/OAuth | OAuth/JWT authentication under `src/interfaces/oauth/`. Dex user CRUD (`/api/v1/users`) was removed; Dex users must be managed another way (e.g. `kubectl`/Dex config) if needed. |
| Qdrant/plugin container | Agentic-tools provides the operational and vector database tool implementations used by the server. |

## Deployment shape

- `charts/` is the standalone nlp-ms Helm chart.
- `charts/nlp-ms-stack/` is the umbrella release used by the development
  deployment script; it bundles nlp-ms and related resources. The
  vendored `dot-ai-controller` chart it used to also bundle was removed
  in PRD #55 (2026-07-21) — zero live consumers of any of its 5 CRDs.
  Git-backed knowledge sources are handled natively by the in-repo
  `knowledgeSync` CronJob worker (PRD #1), not a controller.
- `charts/templates/kb-sync-cronjob.yaml` creates a recurring Git KB sync
  CronJob plus a post-install/post-upgrade initialization Job.
- `scripts/deploy-dev-complete.sh` is the current dev deployment path.
- `tests/integration/infrastructure/run-integration-tests.sh` owns the Kind
  test-cluster lifecycle, image loading, Helm deployment, and isolated batch
  execution.

## Build and test boundaries

- TypeScript source is compiled from `src/` to `dist/` using `tsconfig.json`.
- `npm run build` runs TypeScript compilation; `postbuild` copies the Dex
  protobuf into `dist/` because it is a runtime asset.
- Unit tests use `vitest.unit.config.ts`.
- Integration tests use `vitest.integration.config.ts` and are orchestrated
  in isolated batches: `infra`, `kb`, `intent`, `intent-edge`, `spec`,
  `spec-edge`, and `authentication` (`--list-batches` shows live
  definitions). CI runs a separate 10-job matrix over the same script using
  bare filename args rather than these batch names — see
  `tests/integration/README.md`'s CI/CD Integration section.
- OpenAPI is generated from the route registry via `npm run generate:openapi`.

## Architectural risks / documentation follow-ups

1. The Taskmaster task description for this inventory is stale: it references
   an eight-tool upstream registry and removed tools. The current registry has
   five tools listed above.
2. The main server and agentic-tools plugin are separate deployment/runtime
   boundaries, not one in-process module.
