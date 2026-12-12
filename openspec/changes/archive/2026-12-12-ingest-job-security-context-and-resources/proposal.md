## Why

The Job that the server creates at runtime for every knowledge ingest (`buildKnowledgeIngestionJobManifest`, `src/core/knowledge-ingestion-job.ts`) has no `securityContext` on its pod or its container and no `resources`. #425 gave every pod the chart renders a non-root user, no privilege escalation, every capability dropped, the runtime's seccomp profile, a read-only root filesystem and resource requests (`podSecurityContext`, `securityContext` and the `resources` keys in `charts/values.yaml`), but this Job is a hand-built manifest that the chart does not render, so none of it reaches it. An ingest Job pod keeps privilege escalation, the default capability set, no seccomp profile, a writable root filesystem and no requests or limits. A namespace that enforces the Pod Security Standards `restricted` profile rejects it, and a burst of ingests has no resource bound (GitHub #584, found while implementing #425).

## What Changes

- The chart hands the server three env variables, each a JSON object: `KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT`, `KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT` and `KNOWLEDGE_INGESTION_RESOURCES`. The two contexts are the top-level `podSecurityContext` and `securityContext` values, rendered through the helper that renders every other pod's context, so the same checks and the same `null` semantics apply. The resources come from a new key, `knowledge.ingestionJob.resources`.
- `buildKnowledgeIngestionJobManifest` puts what the variables hold on the Job's pod spec (`securityContext`), its container (`securityContext`, `resources`), and nothing else. With no variable set, the manifest is byte for byte what it is today. A variable that holds malformed JSON or anything but a JSON object fails the ingest with a controlled error, before any Job is submitted: a security control never silently becomes "none".
- `src/` holds no copy of the defaults: they live in `charts/values.yaml` only.
- Docs and values comments list the ingest Job among the pods that get the context, and the "not covered" note about #584 is removed.
- Not breaking: no MCP tool schema, no REST shape, no Job field other than the three new ones changes. Changelog fragment type `bugfix`.

## Capabilities

### New Capabilities
- `knowledge-ingestion-job-pod-security`: the pod and container security context and the resources of the knowledge ingestion Job, where they come from, and how a bad value is refused.

### Modified Capabilities

(none: `knowledge-ingestion-job-wait` covers how the Job is waited on, not how its pod is built.)

## Impact

- `src/core/knowledge-ingestion-job.ts`: three optional keys on the manifest, one helper that reads a JSON object from an env variable.
- `charts/templates/deployment.yaml`: three env entries on the server container. `charts/values.yaml`: `knowledge.ingestionJob.resources` and comments. No other template changes; `charts/nlp-ms-stack` needs no change.
- Tests: `tests/unit/core/knowledge-ingestion-job.test.ts`, a new `tests/unit/helm/ingest-job-security-context-env.test.ts`, and `tests/integration/tools/manage-knowledge.test.ts`.
- Docs: `docs/ai-engine/setup/deployment.md`; `changelog.d/584-ingest-job-security-context-and-resources.bugfix.md`.
- Runtime: an ingest Job pod now runs as UID 10001 on a read-only root filesystem with requests and limits. The worker writes nothing to disk (design D5), so no volume is added.
- Upgrade: `helm upgrade --reuse-values` rebuilds the values from the old release's chart, so the new chart's defaults are not applied. A release from a chart that already has #425's `podSecurityContext` and `securityContext` keeps them: its server gets the two context variables and its ingest Jobs get the same contexts as its other pods, but it has no `knowledge.ingestionJob.resources`, so its Jobs get no resources until the values are passed again (`--reset-then-reuse-values`). A release from before #425 has none of the keys and its Jobs stay as they were.
