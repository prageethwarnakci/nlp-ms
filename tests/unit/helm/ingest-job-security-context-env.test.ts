/**
 * Unit Test: the chart hands the knowledge ingestion Job its security context and resources through three server env entries
 * (GitHub issue #584, OpenSpec change ingest-job-security-context-and-resources, design D1 to D3)
 *
 * The Job that the server creates for an ingest is a hand-built manifest (src/core/knowledge-ingestion-job.ts) that the chart does
 * not render, so #425's pod and container security contexts and its resources never reached it. The chart now gives the server
 * the JSON of each as an env variable, next to the other KNOWLEDGE_INGESTION_* entries:
 *
 *   - KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT       the top-level `podSecurityContext`, as the server pod gets it;
 *   - KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT the top-level `securityContext`, as the server's container gets it;
 *   - KNOWLEDGE_INGESTION_RESOURCES                  `knowledge.ingestionJob.resources` (the KB-reconcile CronJob's numbers).
 *
 * An empty context or an empty resources value renders no entry, so "no variable" and "no context" mean the same. A value that
 * is not a map fails the render and names the key. `helm upgrade --reuse-values` keeps the old release's values, so the new chart's
 * defaults for a key the old chart lacked are not applied, and the render has three cases: a values file without
 * `knowledge.ingestionJob` (a release from #425's chart up to this change, which has the two context keys and not this one)
 * renders with the two context entries and without the resources entry; a values file with none of the three keys (a release from
 * before #425) renders with none of the three entries; and a release with all three keys is the default render.
 *
 * Validates Helm template rendering only (no live cluster); the Job's own manifest is tested in tests/unit/core.
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

const POD_VARIABLE = 'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT';
const CONTAINER_VARIABLE = 'KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT';
const RESOURCES_VARIABLE = 'KNOWLEDGE_INGESTION_RESOURCES';
const ALL_VARIABLES = [POD_VARIABLE, CONTAINER_VARIABLE, RESOURCES_VARIABLE];

interface EnvEntry {
  name: string;
  value?: string;
}

interface Container {
  name: string;
  env?: EnvEntry[];
  securityContext?: Record<string, unknown>;
}

interface PodSpec {
  securityContext?: Record<string, unknown>;
  containers?: Container[];
  initContainers?: Container[];
}

interface Resource {
  kind?: string;
  metadata?: { name?: string };
  spec?: {
    template?: { spec?: PodSpec };
    jobTemplate?: { spec?: { template?: { spec?: PodSpec } } };
  };
}

function render(options: HelmTemplateOptions = {}): Resource[] {
  return helmTemplateDocs<Resource>({ release: 'test-ingest-ctx', ...options });
}

/** The pod spec of a Deployment or Job (`spec.template`) or of a CronJob (`spec.jobTemplate.spec.template`). */
function podSpecOf(doc: Resource): PodSpec | undefined {
  return doc.spec?.template?.spec ?? doc.spec?.jobTemplate?.spec?.template?.spec;
}

/** The server Deployment's pod spec and its one `mcp-server` container. */
function server(docs: Resource[]): { pod: PodSpec; container: Container } {
  const found = docs
    .filter((doc) => doc.kind === 'Deployment')
    .flatMap((doc) => (podSpecOf(doc)?.containers ?? []).map((container) => ({ pod: podSpecOf(doc) as PodSpec, container })))
    .filter(({ container }) => container.name === 'mcp-server');
  expect(found).toHaveLength(1);
  return found[0];
}

function serverEnvNames(docs: Resource[]): string[] {
  return (server(docs).container.env ?? []).map((entry) => entry.name);
}

/** The value of one server env entry, or undefined when the entry is absent. */
function envValue(docs: Resource[], name: string): string | undefined {
  return (server(docs).container.env ?? []).find((entry) => entry.name === name)?.value;
}

/** The server env entry parsed as JSON; fails when the entry is absent or its value is not JSON. */
function envJson(docs: Resource[], name: string): Record<string, unknown> {
  const value = envValue(docs, name);
  expect(value, `the server has no ${name} entry`).toBeDefined();
  return JSON.parse(value as string);
}

describe('the ingest Job env entries on the server: the defaults (#584)', () => {
  const docs = render();

  test('all three entries exist and each value is valid JSON', () => {
    for (const name of ALL_VARIABLES) {
      expect(serverEnvNames(docs), name).toContain(name);
      expect(() => JSON.parse(envValue(docs, name) as string), name).not.toThrow();
    }
  });

  test('the pod context is the chart default, with the IDs as numbers', () => {
    const pod = envJson(docs, POD_VARIABLE);

    expect(pod).toEqual({
      runAsGroup: 10001,
      runAsNonRoot: true,
      runAsUser: 10001,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    expect(typeof pod.runAsUser).toBe('number');
    expect(typeof pod.runAsGroup).toBe('number');
    // Kubernetes rejects a quoted ID: the value in the env text is `10001`, not `"10001"`.
    expect(envValue(docs, POD_VARIABLE)).toContain('"runAsUser":10001');
    expect(envValue(docs, POD_VARIABLE)).toContain('"runAsGroup":10001');
  });

  test('the container context is the chart default', () => {
    expect(envJson(docs, CONTAINER_VARIABLE)).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
      readOnlyRootFilesystem: true,
    });
  });

  test('the resources are the KB-reconcile numbers, with no ephemeral-storage', () => {
    const resources = envJson(docs, RESOURCES_VARIABLE) as { requests: Record<string, string>; limits: Record<string, string> };

    expect(resources).toEqual({
      requests: { cpu: '50m', memory: '128Mi' },
      limits: { cpu: '500m', memory: '1Gi' },
    });
    expect(resources.requests).not.toHaveProperty('ephemeral-storage');
    expect(resources.limits).not.toHaveProperty('ephemeral-storage');
  });

  test('the contexts are the ones the server pod and its container render, and the KB-reconcile pod too', () => {
    const { pod, container } = server(docs);
    const reconcile = docs.find((doc) => doc.kind === 'CronJob' && (podSpecOf(doc)?.containers ?? []).some((c) => c.name === 'kb-reconcile'));
    expect(reconcile, 'the default render has a KB-reconcile CronJob').toBeDefined();
    const reconcilePod = podSpecOf(reconcile as Resource) as PodSpec;
    const reconcileContainer = (reconcilePod.containers ?? []).find((c) => c.name === 'kb-reconcile') as Container;

    expect(envJson(docs, POD_VARIABLE)).toEqual(pod.securityContext);
    expect(envJson(docs, CONTAINER_VARIABLE)).toEqual(container.securityContext);
    expect(envJson(docs, POD_VARIABLE)).toEqual(reconcilePod.securityContext);
    expect(envJson(docs, CONTAINER_VARIABLE)).toEqual(reconcileContainer.securityContext);
  });

  test('the entries are on the server container only, once each', () => {
    const holders: string[] = [];
    for (const doc of docs) {
      const pod = podSpecOf(doc);
      for (const container of [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])]) {
        for (const entry of container.env ?? []) {
          if (ALL_VARIABLES.includes(entry.name)) holders.push(`${doc.kind}/${container.name}/${entry.name}`);
        }
      }
    }

    expect(holders.sort()).toEqual(ALL_VARIABLES.map((name) => `Deployment/mcp-server/${name}`).sort());
  });
});

describe('the ingest Job env entries follow the values (#584)', () => {
  test('a field of the container context set in the values reaches the entry, and the others stay', () => {
    const docs = render({ set: ['securityContext.readOnlyRootFilesystem=false'] });

    expect(envJson(docs, CONTAINER_VARIABLE)).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
      readOnlyRootFilesystem: false,
    });
    expect(envJson(docs, CONTAINER_VARIABLE)).toEqual(server(docs).container.securityContext);
    expect(envJson(docs, POD_VARIABLE)).toEqual(server(docs).pod.securityContext);
  });

  test.each([
    ['--set', { set: ['podSecurityContext.runAsUser=10002'] }],
    ['--set-string', { setString: ['podSecurityContext.runAsUser=10002'] }],
    ['--set-json', { setJson: ['podSecurityContext.runAsUser=10002'] }],
  ] as [string, HelmTemplateOptions][])('a runAsUser set with %s is a number in the entry, and the other pod fields stay', (_flag, options) => {
    const docs = render(options);
    const pod = envJson(docs, POD_VARIABLE);

    expect(pod).toEqual({
      runAsGroup: 10001,
      runAsNonRoot: true,
      runAsUser: 10002,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    expect(typeof pod.runAsUser).toBe('number');
    expect(envValue(docs, POD_VARIABLE)).toContain('"runAsUser":10002');
    expect(envJson(docs, POD_VARIABLE)).toEqual(server(docs).pod.securityContext);
  });

  test('podSecurityContext set to null drops the pod entry only', () => {
    const docs = render({ set: ['podSecurityContext=null'] });
    const names = serverEnvNames(docs);

    expect(names).not.toContain(POD_VARIABLE);
    expect(names).toContain(CONTAINER_VARIABLE);
    expect(names).toContain(RESOURCES_VARIABLE);
    expect(server(docs).pod.securityContext).toBeUndefined();
  });

  test('securityContext set to null drops the container entry only', () => {
    const docs = render({ set: ['securityContext=null'] });
    const names = serverEnvNames(docs);

    expect(names).not.toContain(CONTAINER_VARIABLE);
    expect(names).toContain(POD_VARIABLE);
    expect(names).toContain(RESOURCES_VARIABLE);
    expect(server(docs).container.securityContext).toBeUndefined();
  });

  test('a context whose every key is null renders no entry, not an empty object', () => {
    const docs = render({
      set: [
        'podSecurityContext.runAsNonRoot=null',
        'podSecurityContext.runAsUser=null',
        'podSecurityContext.runAsGroup=null',
        'podSecurityContext.seccompProfile=null',
      ],
    });

    expect(serverEnvNames(docs)).not.toContain(POD_VARIABLE);
    expect(envValue(docs, POD_VARIABLE)).toBeUndefined();
    expect(server(docs).pod.securityContext).toBeUndefined();
  });

  test('runAsUser and runAsGroup set to null (OpenShift) leave a pod context with no IDs and the other fields', () => {
    const docs = render({ set: ['podSecurityContext.runAsUser=null', 'podSecurityContext.runAsGroup=null'] });
    const pod = envJson(docs, POD_VARIABLE);

    expect(pod).toEqual({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    expect(pod).not.toHaveProperty('runAsUser');
    expect(pod).not.toHaveProperty('runAsGroup');
    expect(pod).toEqual(server(docs).pod.securityContext);
  });

  test('a resources value set in the values reaches the entry, and the other numbers stay', () => {
    const docs = render({ set: ['knowledge.ingestionJob.resources.limits.memory=2Gi'] });

    expect(envJson(docs, RESOURCES_VARIABLE)).toEqual({
      requests: { cpu: '50m', memory: '128Mi' },
      limits: { cpu: '500m', memory: '2Gi' },
    });
  });

  test('resources set to null drops the resources entry only', () => {
    const docs = render({ set: ['knowledge.ingestionJob.resources=null'] });
    const names = serverEnvNames(docs);

    expect(names).not.toContain(RESOURCES_VARIABLE);
    expect(names).toContain(POD_VARIABLE);
    expect(names).toContain(CONTAINER_VARIABLE);
  });

  test('the server pod keeps its own resources: the Job entry does not take them', () => {
    const docs = render();

    expect(envJson(docs, RESOURCES_VARIABLE)).not.toHaveProperty('requests.ephemeral-storage');
    expect(envValue(docs, RESOURCES_VARIABLE)).not.toContain('512Mi');
    expect(envValue(docs, RESOURCES_VARIABLE)).not.toContain('2Gi');
  });
});

describe('the ingest Job env entries refuse a bad value at render time (#584)', () => {
  test('a podSecurityContext that is not a map fails with the helper message naming the key', () => {
    const run = runHelmTemplate({ set: ['podSecurityContext=7'] });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/podSecurityContext is 7, but it must be a map/);
  });

  test.each([
    ['a string', { set: ['knowledge.ingestionJob.resources=fast'] }],
    ['a list', { setJson: ['knowledge.ingestionJob.resources=["50m","128Mi"]'] }],
    ['a number', { set: ['knowledge.ingestionJob.resources=7'] }],
  ] as [string, HelmTemplateOptions][])('knowledge.ingestionJob.resources as %s fails and names the key', (_label, options) => {
    const run = runHelmTemplate(options);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('knowledge.ingestionJob.resources');
  });

  test('knowledge.ingestionJob that is not a map fails and names the key, not a template function', () => {
    const run = runHelmTemplate({ set: ['knowledge.ingestionJob=oops'] });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/knowledge\.ingestionJob is "oops", but it must be a map/);
    expect(run.stderr).not.toContain('interface conversion');
  });

  test('a null the chart does not define inside the resources is dropped, as for the contexts', () => {
    const docs = render({ set: ['knowledge.ingestionJob.resources.limits.ephemeral-storage=null'] });

    expect(envJson(docs, RESOURCES_VARIABLE)).toEqual({
      requests: { cpu: '50m', memory: '128Mi' },
      limits: { cpu: '500m', memory: '1Gi' },
    });
    expect(envValue(docs, RESOURCES_VARIABLE)).not.toContain('null');
  });
});

describe('the ingest Job env entries on the values of a release upgraded with --reuse-values (#584)', () => {
  // `helm upgrade --reuse-values` sets the chart's values to the old release's coalesced values, so the new chart's defaults for a
  // key the old chart lacked are not applied (the unit test cannot run an upgrade: it renders the values such a release has).
  // Helm deletes a key set to null, so a values file that sets a key to null renders as if the old release never had it.
  //
  // A release from #425's chart up to this change: it has podSecurityContext and securityContext (they are #425's keys) and no
  // knowledge.ingestionJob, so `.Values.knowledge` has no `ingestionJob`, as in that release's coalesced values.
  const FROM_425_VALUES = 'knowledge:\n  ingestionJob: null\n';
  // A release from before #425: none of the three keys exist.
  const BEFORE_425_VALUES = 'podSecurityContext: null\nsecurityContext: null\nknowledge:\n  ingestionJob: null\n';

  test('a release from #425 up to this change (no knowledge.ingestionJob) renders, with the two context entries and no resources entry', () => {
    const docs = render({ values: FROM_425_VALUES });
    const names = serverEnvNames(docs);

    // Its Jobs get the same contexts as its other pods, and no resources, as before this change.
    expect(names).toContain(POD_VARIABLE);
    expect(names).toContain(CONTAINER_VARIABLE);
    expect(names).not.toContain(RESOURCES_VARIABLE);
    expect(envJson(docs, POD_VARIABLE)).toEqual(server(docs).pod.securityContext);
    expect(envJson(docs, CONTAINER_VARIABLE)).toEqual(server(docs).container.securityContext);
  });

  test('a release from before #425 (no podSecurityContext, securityContext or knowledge.ingestionJob) renders, with none of the three entries', () => {
    // Passes without a template change: the three entries are each rendered only when their value is there. It pins the case, so
    // a change that gave a release with none of the keys an entry (a default in the template, say) fails here.
    const docs = render({ values: BEFORE_425_VALUES });
    const names = serverEnvNames(docs);

    for (const name of ALL_VARIABLES) {
      expect(names, name).not.toContain(name);
      expect(envValue(docs, name), name).toBeUndefined();
    }
    expect(server(docs).pod.securityContext).toBeUndefined();
    expect(server(docs).container.securityContext).toBeUndefined();
  });

  test('every other knowledge entry of the server is the same as in the default render, in both cases', () => {
    const current = render();

    expect(serverEnvNames(render({ values: FROM_425_VALUES }))).toEqual(serverEnvNames(current).filter((name) => name !== RESOURCES_VARIABLE));
    expect(serverEnvNames(render({ values: BEFORE_425_VALUES }))).toEqual(serverEnvNames(current).filter((name) => !ALL_VARIABLES.includes(name)));
  });
});
