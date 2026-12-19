/**
 * Unit Test: every pod the chart's own templates render carries a securityContext, and the Jobs, CronJobs and Redis carry
 * resources (GitHub issue #425, found by the security audit of the #350 shared spent-nonce store, finding A1-P2)
 *
 * Before the fix no pod set a securityContext, and the runtime image set no USER, so every container ran as root, including
 * the migrate Job that #350 renders whenever Postgres is configured; the server, Redis and agentic-tools had resource requests
 * and limits, the Jobs, CronJobs and CNPG pods had none. The chart now sets:
 *
 *   - the nlp-ms image's pods (the server, the audit-retention CronJob and migrate Job, the KB-reconcile CronJob, the KB-sync
 *     CronJobs and hook Jobs): podSecurityContext and securityContext (values.yaml), the image's numeric user, a read-only root
 *     filesystem and emptyDir mounts over the four paths the server writes (/app/sessions, /app/tmp, /app/eval, /tmp);
 *   - Redis (the chart's default image, whose own non-root user is UID 999) and the built-in agentic-tools plugin (an image this
 *     repository builds, user 10001): non-root, no privilege escalation, dropped capabilities, RuntimeDefault seccomp; Redis
 *     also a read-only root filesystem, the plugin a writable one (see its test below);
 *   - plugins and the local-embeddings service, whose images the chart does not build: a hardening set that suits most images
 *     and breaks some (no privilege escalation, dropped capabilities with NET_BIND_SERVICE kept for a root image, RuntimeDefault
 *     seccomp), no user ID forced; a plugin's own keys merge into it key by key;
 *   - resources for the Jobs and CronJobs and, as an option, for the CNPG Postgres pods (no default: the operator owns them),
 *     ephemeral storage and a size limit on every emptyDir of the server and the KB-sync pods (SonarCloud, PR #588 review).
 * The CNPG Cluster gets no securityContext from the chart: the operator already applies its restricted one. The vendored Qdrant
 * StatefulSet is hardened through the `qdrant.*` values (capabilities dropped, RuntimeDefault seccomp, its root init container
 * off, GitHub issue #585), and its container has an ephemeral-storage request and limit from `qdrant.resources` (GitHub issue
 * #612). Two things in the subchart stay, because no value reaches them, and the guards below list them exactly: its `helm test`
 * Pod has no context, and its two emptyDirs have no sizeLimit (they are bounded only as part of their Pod, by that limit).
 *
 * Every override has a values key, an invalid value fails the render and names the key (as for postgres.instances, #488), and
 * the render covers every pod template: a pod template added to the chart without a securityContext fails this file.
 *
 * Validates Helm template rendering only (no live cluster). It cannot show that a pod starts with these contexts. That was tried
 * with `docker run` instead, on the image built from this repository's Dockerfile and on the Redis and agentic-tools images, with
 * the user, read-only root filesystem, dropped capabilities and no-new-privileges flags that match the defaults: the server
 * (health, the version tool writing a session file, DEBUG_NLP_MS=true writing debug files and datasets), the migrate and
 * retention entrypoints against Postgres, the KB-sync clone path, Redis, and the plugin's health and kubectl calls.
 */

import { describe, test, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

type Bag = Record<string, unknown>;
interface Resources {
  requests?: Record<string, string>;
  limits?: Record<string, string>;
}
interface Container {
  name: string;
  securityContext?: Bag;
  resources?: Resources;
  volumeMounts?: { name: string; mountPath: string; subPath?: string }[];
}
interface PodSpec {
  securityContext?: Bag;
  containers: Container[];
  initContainers?: Container[];
  volumes?: { name: string; emptyDir?: { sizeLimit?: string }; configMap?: Bag }[];
}
interface PodTemplate {
  metadata?: { annotations?: Record<string, string> };
  spec: PodSpec;
}
interface Doc {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  /** Absent on a ConfigMap, a Secret, a ServiceAccount and a ClusterRole. A bare Pod carries the pod spec itself. */
  spec?: Partial<PodSpec> & {
    resources?: Resources;
    podSecurityContext?: Bag;
    seccompProfile?: Bag;
    template?: PodTemplate;
    jobTemplate?: { spec: { template: PodTemplate } };
    volumeClaimTemplates?: { metadata: { name: string } }[];
  };
}
interface Workload {
  kind: string;
  name: string;
  pod: PodSpec;
  /** The annotations of the pod template (of a bare Pod, its own). */
  annotations: Record<string, string>;
  /** The volumes a StatefulSet creates for each pod, which its containers may mount without a `volumes` entry. */
  claims: string[];
}

/** Every pod template at once: the KB-sync source, local embeddings, a user plugin, an external plugin, an MCP server and the corporate CA. */
const MAXIMAL_VALUES = `
knowledgeSync:
  enabled: true
  sources:
    - name: docs
      repository:
        url: https://github.com/example/kb
      basePath: kb
      schedule: "0 */6 * * *"
localEmbeddings:
  enabled: true
  image:
    repository: ghcr.io/huggingface/text-embeddings-inference
    tag: cpu-1.8
  model: BAAI/bge-small-en-v1.5
plugins:
  my-company-tools:
    enabled: true
    image:
      repository: registry.example.com/my-tools
      tag: "1.0.0"
    port: 8082
  my-external-plugin:
    enabled: true
    endpoint: http://my-plugin.other.svc:8080
corporateCa:
  configMapName: nlp-ms-corporate-ca
mcpServers:
  prometheus:
    enabled: true
    endpoint: http://prometheus-mcp-server.nlp-ms.svc.cluster.local:8080/mcp
    attachTo:
      - query
`;

const renders = new Map<string, Doc[]>();

/** `helm template` of the chart with MAXIMAL_VALUES (or `values`) and the extra `--set` style `args`; cached per input. */
function render(args: string[] = [], values: string = MAXIMAL_VALUES): Doc[] {
  const key = JSON.stringify([args, values]);
  let docs = renders.get(key);
  if (!docs) {
    const text = execFileSync('helm', ['template', 'sc', './charts', '-f', '-', ...args], {
      encoding: 'utf-8',
      input: values,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    docs = (yaml.loadAll(text) as (Doc | null)[]).filter((doc): doc is Doc => Boolean(doc));
    renders.set(key, docs);
  }
  return docs;
}

/** Every pod the documents define: the pod template of a Deployment, StatefulSet, Job or CronJob, and a bare `kind: Pod` (a `helm test` hook). */
function workloads(docs: Doc[]): Workload[] {
  return docs.flatMap((doc) => {
    const template: PodTemplate | undefined =
      doc.kind === 'CronJob'
        ? doc.spec?.jobTemplate?.spec.template
        : doc.kind === 'Pod' && doc.spec?.containers
          ? { spec: doc.spec as PodSpec, metadata: doc.metadata }
          : doc.spec?.template;
    if (!template) return [];
    return [
      {
        kind: doc.kind,
        name: doc.metadata.name,
        pod: template.spec,
        annotations: template.metadata?.annotations ?? {},
        claims: (doc.spec?.volumeClaimTemplates ?? []).map((c) => c.metadata.name),
      },
    ];
  });
}

/** Every container of a pod, init containers included, as `name` and whether it is an init container. */
const allContainers = (pod: PodSpec): { container: Container; init: boolean }[] => [
  ...pod.containers.map((container) => ({ container, init: false })),
  ...(pod.initContainers ?? []).map((container) => ({ container, init: true })),
];

function workload(docs: Doc[], name: string): Workload {
  const found = workloads(docs).filter((w) => w.name === name);
  expect(found, `one pod template named ${name}`).toHaveLength(1);
  return found[0];
}

function container(docs: Doc[], name: string): Container {
  const { pod } = workload(docs, name);
  expect(pod.containers, `one container in ${name}`).toHaveLength(1);
  return pod.containers[0];
}

const isEmpty = (bag: Bag | undefined): boolean => !bag || Object.keys(bag).length === 0;

/** The pod and first-container contexts of the named pods. */
const contextsOf = (docs: Doc[], names: readonly string[]) =>
  names.map((name) => {
    const w = workload(docs, name);
    return { name, pod: w.pod.securityContext, container: w.pod.containers[0].securityContext };
  });

/** A Kubernetes quantity as a number (bytes, or cores for `m`): the forms the chart's defaults and these tests use. */
function quantity(text: string | number): number {
  const match = /^(\d+(?:\.\d+)?)(m|k|Ki|Mi|Gi|Ti|M|G|T)?$/.exec(String(text));
  if (!match) throw new Error(`unsupported quantity ${text}`);
  const unit: Record<string, number> = { m: 0.001, k: 1e3, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, M: 1e6, G: 1e9, T: 1e12 };
  return Number(match[1]) * (match[2] ? unit[match[2]] : 1);
}

const DOCKERFILE = path.join(__dirname, '../../../Dockerfile');

/** The Dockerfile's instructions, one string each: continuation lines joined, comments and blank lines dropped. */
function dockerfileInstructions(): string[] {
  const instructions: string[] = [];
  let current = '';
  for (const raw of fs.readFileSync(DOCKERFILE, 'utf-8').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    current += `${current ? ' ' : ''}${line.replace(/\\$/, '').trim()}`;
    if (!line.endsWith('\\')) {
      instructions.push(current);
      current = '';
    }
  }
  return instructions;
}

/** MAXIMAL_VALUES with `overrides` merged into the user plugin's entry (a values key that `--set` cannot spell as a map). */
function withUserPlugin(overrides: Bag): string {
  const parsed = yaml.load(MAXIMAL_VALUES) as { plugins: Record<string, Bag> };
  parsed.plugins['my-company-tools'] = { ...parsed.plugins['my-company-tools'], ...overrides };
  return yaml.dump(parsed);
}

/**
 * MAXIMAL_VALUES with the keys of each entry of `overrides` merged into the values key of that name, as a values file. For a
 * number, which `--set` types as an int64 and a values file or `--set-json` as a float64, so only a file can show what Helm
 * gives a template for it (CR-013).
 */
function withValues(overrides: Record<string, Bag>): string {
  const parsed = yaml.load(MAXIMAL_VALUES) as Record<string, Bag>;
  for (const [key, value] of Object.entries(overrides)) parsed[key] = { ...parsed[key], ...value };
  return yaml.dump(parsed);
}

/** The pods built from the nlp-ms image, in render order: the six that share podSecurityContext and securityContext. */
const NLP_MS_WORKLOADS: readonly string[] = [
  'sc-nlp-ms',
  'sc-nlp-ms-audit-retention',
  'sc-nlp-ms-audit-retention-migrate',
  'sc-nlp-ms-kb-reconcile',
  'sc-nlp-ms-kb-sync-docs',
  'sc-nlp-ms-kb-sync-docs-init',
];
const NLP_MS_POD_CONTEXT = { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } };
const NLP_MS_CONTAINER_CONTEXT = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } };
/**
 * The hardening set for a plugin image the chart does not build: no user ID and no read-only root filesystem, which the chart
 * cannot know a plugin image supports. NET_BIND_SERVICE stays for an image that runs as root and listens below 1024, such as the
 * local-embeddings service on port 80 (a non-root process cannot use an added capability, so agentic-tools has none).
 */
const PLUGIN_POD_CONTEXT = { seccompProfile: { type: 'RuntimeDefault' } };
const PLUGIN_CONTAINER_CONTEXT = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ['ALL'], add: ['NET_BIND_SERVICE'] },
};
/** A non-root process cannot use an added capability, and agentic-tools listens on 8080: it adds none (PR #588 review). */
const AGENTIC_TOOLS_CONTAINER_CONTEXT = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };
const REDIS = 'sc-nlp-ms-audit-cache';
const AGENTIC_TOOLS = 'sc-agentic-tools';
const QDRANT = 'sc-qdrant';
const USER_PLUGIN = 'sc-my-company-tools';
const LOCAL_EMBEDDINGS = 'sc-local-embeddings';

describe('every pod template carries a securityContext', () => {
  test('the maximal render has exactly the pod templates this file covers', () => {
    expect(
      workloads(render())
        .map((w) => `${w.kind}/${w.name}`)
        .sort()
    ).toEqual([
      'CronJob/sc-nlp-ms-audit-retention',
      'CronJob/sc-nlp-ms-kb-reconcile',
      'CronJob/sc-nlp-ms-kb-sync-docs',
      'Deployment/sc-agentic-tools',
      'Deployment/sc-local-embeddings',
      'Deployment/sc-my-company-tools',
      'Deployment/sc-nlp-ms',
      'Deployment/sc-nlp-ms-audit-cache',
      'Job/sc-nlp-ms-audit-retention-migrate',
      'Job/sc-nlp-ms-kb-sync-docs-init',
      'Pod/sc-qdrant-test-db-interaction',
      'StatefulSet/sc-qdrant',
    ]);
  });

  test('a bare Pod and an init container are pod templates too: the inventory sees them (PR #588 review)', () => {
    const synthetic: Doc = {
      kind: 'Pod',
      metadata: { name: 'bare', annotations: { 'helm.sh/hook': 'test' } },
      spec: { containers: [{ name: 'main' }], initContainers: [{ name: 'setup' }] },
    };
    const [found] = workloads([synthetic]);
    expect(found?.kind).toBe('Pod');
    expect(found?.name).toBe('bare');
    expect(allContainers(found.pod).map((c) => `${c.init ? 'init ' : ''}${c.container.name}`)).toEqual(['main', 'init setup']);
  });

  test('no pod renders without a pod securityContext, and no container, init containers included, without its own', () => {
    // Everything the chart's own templates render is covered, and so is the vendored Qdrant StatefulSet: its values set the
    // pod and container contexts and switch off its root init container (GitHub issue #585). What is left is the subchart's
    // `helm test` Pod, an accepted gap (GitHub issue #612): a hook that only `helm test` creates, whose template has no `if`
    // and no securityContext, and the subchart exposes only its image and resources. A patch to the vendored archive would not
    // survive `helm dependency update`, and its script needs root (it writes $HOME/.curlrc). The list is exact, so a new bare
    // pod or init container fails here, and a fixed one fails until it is removed from it. The knowledge ingestion Job the
    // server creates at runtime is not rendered by the chart (#584).
    const bare = workloads(render()).flatMap((w) => [
      ...(isEmpty(w.pod.securityContext) ? [`${w.kind}/${w.name}: pod`] : []),
      ...allContainers(w.pod)
        .filter(({ container: c }) => isEmpty(c.securityContext))
        .map(({ container: c, init }) => `${w.kind}/${w.name}: ${init ? 'init container' : 'container'} ${c.name}`),
    ]);
    expect([...bare].sort(), 'only the subchart helm test Pod, which no value reaches (GitHub issue #612)').toEqual([
      'Pod/sc-qdrant-test-db-interaction: container test-script',
      'Pod/sc-qdrant-test-db-interaction: pod',
    ]);
  });

  test.each([...NLP_MS_WORKLOADS, REDIS, AGENTIC_TOOLS, QDRANT])(
    '%s sets every container field the Pod Security Standards restricted profile asks for, init containers included',
    (name) => {
      const { pod } = workload(render(), name);
      for (const { container: c } of allContainers(pod)) {
        // A container's own field wins over the pod's, as in Kubernetes.
        const effective = { ...pod.securityContext, ...c.securityContext } as Bag & { capabilities?: { drop?: string[]; add?: string[] } };
        expect(effective.allowPrivilegeEscalation, `${name}: allowPrivilegeEscalation`).toBe(false);
        expect(effective.runAsNonRoot, `${name}: runAsNonRoot`).toBe(true);
        expect(effective.seccompProfile, `${name}: seccompProfile`).toEqual({ type: 'RuntimeDefault' });
        expect(effective.capabilities?.drop, `${name}: capabilities.drop`).toEqual(['ALL']);
        // The profile allows adding back NET_BIND_SERVICE and nothing else.
        for (const added of effective.capabilities?.add ?? []) expect(added, `${name}: capabilities.add`).toBe('NET_BIND_SERVICE');
        expect(effective.privileged, `${name}: privileged`).not.toBe(true);
      }
    }
  );
});

describe('the nlp-ms image runs as its non-root user with a read-only root filesystem', () => {
  test.each(NLP_MS_WORKLOADS)('%s: the default pod and container securityContext', (name) => {
    const w = workload(render(), name);
    expect(w.pod.securityContext).toEqual(NLP_MS_POD_CONTEXT);
    expect(w.pod.containers).toHaveLength(1);
    expect(w.pod.containers[0].securityContext).toEqual(NLP_MS_CONTAINER_CONTEXT);
  });

  test('the migrate Job that #350 renders whenever Postgres is configured is no longer root', () => {
    const migrate = workload(render(), 'sc-nlp-ms-audit-retention-migrate');
    expect(migrate.kind).toBe('Job');
    expect(migrate.pod.securityContext?.runAsNonRoot).toBe(true);
    expect(migrate.pod.securityContext?.runAsUser).toBe(10001);
    // Also with audit retention off, the case #350 widened: the Job still renders, with the same context.
    const withoutRetention = workload(render(['--set', 'auditRetention.enabled=false']), 'sc-nlp-ms-audit-retention-migrate');
    expect(withoutRetention.pod.securityContext).toEqual(NLP_MS_POD_CONTEXT);
    expect(withoutRetention.pod.containers[0].securityContext).toEqual(NLP_MS_CONTAINER_CONTEXT);
  });

  test('the Dockerfile has no two consecutive RUN instructions: one layer per step (SonarCloud "Merge this RUN instruction", PR #588 review)', () => {
    const words = dockerfileInstructions().map((instruction) => instruction.split(/\s+/)[0].toUpperCase());
    const consecutive = words.flatMap((word, index) => (word === 'RUN' && words[index + 1] === 'RUN' ? [index] : []));
    expect(consecutive, 'indexes of a RUN that is followed by another RUN').toEqual([]);
  });

  test("the image's numeric USER and the chart's default user and group are the same ids", () => {
    const dockerfile = fs.readFileSync(DOCKERFILE, 'utf-8');
    const values = yaml.load(fs.readFileSync(path.join(__dirname, '../../../charts/values.yaml'), 'utf-8')) as {
      podSecurityContext: { runAsUser: number; runAsGroup: number };
    };
    expect(values.podSecurityContext, 'podSecurityContext in charts/values.yaml').toBeDefined();
    const users = dockerfile.split('\n').filter((line) => /^USER\s/.test(line));
    // Numeric, so Kubernetes can verify runAsNonRoot from the image alone, and the last USER, so it is the one that runs.
    expect(users[users.length - 1]).toBe(`USER ${values.podSecurityContext.runAsUser}:${values.podSecurityContext.runAsGroup}`);
    expect(dockerfile).toMatch(new RegExp(`groupadd .*--gid ${values.podSecurityContext.runAsGroup}\\b`));
    expect(dockerfile).toMatch(new RegExp(`useradd .*--uid ${values.podSecurityContext.runAsUser}\\b`));
    // The directories the server writes belong to that user, so an image used without the chart's emptyDirs still starts.
    expect(dockerfile).toMatch(/chown [^\n]*\/app\/sessions[^\n]*\/app\/tmp[^\n]*\/app\/eval/);
  });
});

describe('the paths each pod writes are writable under a read-only root filesystem', () => {
  const emptyDirNames = (pod: PodSpec): string[] => (pod.volumes ?? []).filter((v) => v.emptyDir).map((v) => v.name);
  const mountOf = (c: Container, mountPath: string) => c.volumeMounts?.find((m) => m.mountPath === mountPath);

  test('the server mounts an emptyDir over /app/sessions (checked writable at startup), /app/tmp (debug files), /app/eval (evaluation datasets) and /tmp', () => {
    const { pod } = workload(render(), 'sc-nlp-ms');
    const server = pod.containers[0];
    for (const mountPath of ['/app/sessions', '/app/tmp', '/app/eval', '/tmp']) {
      const mount = mountOf(server, mountPath);
      expect(mount, `a mount at ${mountPath}`).toBeDefined();
      expect(emptyDirNames(pod), `${mountPath} is an emptyDir`).toContain(mount?.name);
    }
  });

  test('the mounts stay when the root filesystem is writable, so the paths do not change with the flag', () => {
    const { pod } = workload(render(['--set', 'securityContext.readOnlyRootFilesystem=false']), 'sc-nlp-ms');
    expect(pod.containers[0].securityContext?.readOnlyRootFilesystem).toBe(false);
    expect(pod.containers[0].volumeMounts?.map((m) => m.mountPath)).toEqual(
      expect.arrayContaining(['/app/sessions', '/app/tmp', '/app/eval', '/tmp'])
    );
  });

  test('the server keeps the plugins, MCP servers and corporate CA mounts next to them', () => {
    const { pod } = workload(render(), 'sc-nlp-ms');
    const optional = ['plugins-config', 'mcp-servers-config', 'corporate-ca'];
    expect(pod.containers[0].volumeMounts?.map((m) => m.name)).toEqual(expect.arrayContaining(optional));
    expect(pod.volumes?.map((v) => v.name)).toEqual(expect.arrayContaining(optional));
    expect(pod.containers[0].volumeMounts?.find((m) => m.name === 'mcp-servers-config')?.mountPath).toBe('/etc/nlp-ms-mcp');
  });

  test('without MCP servers the server has no MCP mount, and the four emptyDirs are still there', () => {
    const { pod } = workload(render(['--set', 'mcpServers=null']), 'sc-nlp-ms');
    expect(pod.volumes?.map((v) => v.name)).not.toContain('mcp-servers-config');
    expect(pod.volumes?.map((v) => v.name)).toEqual(expect.arrayContaining(['sessions', 'app-tmp', 'app-eval', 'tmp']));
  });

  test.each(['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init'])(
    '%s: the clone and the askpass script go to /tmp, an emptyDir, next to the corporate CA mount',
    (name) => {
      const { pod } = workload(render(), name);
      const mount = mountOf(pod.containers[0], '/tmp');
      expect(mount, 'a mount at /tmp').toBeDefined();
      expect(emptyDirNames(pod)).toContain(mount?.name);
      expect(pod.containers[0].volumeMounts?.map((m) => m.mountPath)).toContain('/etc/ssl/certs/corporate-ca.pem');
      expect(pod.volumes?.map((v) => v.name)).toContain('corporate-ca');
    }
  );

  test('the KB-sync pods still render without the corporate CA, with the /tmp mount alone', () => {
    const docs = render(['--set', 'corporateCa.configMapName=']);
    for (const name of ['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init']) {
      const { pod } = workload(docs, name);
      expect(pod.containers[0].volumeMounts?.map((m) => m.mountPath)).toEqual(['/tmp']);
      expect(pod.volumes?.map((v) => v.name)).toHaveLength(1);
    }
  });

  test('every volume mount of every pod names a volume of that pod', () => {
    const dangling = workloads(render()).flatMap((w) => {
      const volumes = new Set([...(w.pod.volumes ?? []).map((v) => v.name), ...w.claims]);
      return w.pod.containers.flatMap((c) => (c.volumeMounts ?? []).filter((m) => !volumes.has(m.name)).map((m) => `${w.name}/${c.name}: ${m.name}`));
    });
    expect(dangling).toEqual([]);
  });

  test.each(['sc-nlp-ms-audit-retention', 'sc-nlp-ms-audit-retention-migrate', 'sc-nlp-ms-kb-reconcile'])(
    '%s writes nothing, so it needs no volume (run read-only against Postgres with `docker run --read-only`)',
    (name) => {
      const { pod } = workload(render(), name);
      expect(pod.volumes ?? []).toEqual([]);
      expect(pod.containers[0].volumeMounts ?? []).toEqual([]);
    }
  );
});

describe('images the chart does not build get the hardening set that suits most images', () => {
  test('Redis runs as the default image\'s own non-root user, because it drops every capability', () => {
    // The official image starts as root and drops to `redis` with setpriv, which needs CAP_SETUID: with every capability
    // dropped and no user it exits with "setresuid failed: Operation not permitted" (shown with docker run). As UID 999 it
    // skips that step and, with --save "", writes nothing, so the root filesystem is read-only.
    const w = workload(render(), REDIS);
    expect(w.pod.securityContext).toEqual({ runAsNonRoot: true, runAsUser: 999, seccompProfile: { type: 'RuntimeDefault' } });
    expect(w.pod.containers[0].securityContext).toEqual(NLP_MS_CONTAINER_CONTEXT);
  });

  test('the built-in agentic-tools plugin runs as the user its image sets, with the root filesystem left writable', () => {
    // The Dockerfile sets USER appuser (a name), which Kubernetes cannot verify against runAsNonRoot without a numeric runAsUser.
    // kubectl writes its cache under $HOME/.kube: silently ignored when read-only for `kubectl get` and `apply --validate=false`
    // (shown against a fake API server), but `apply` with OpenAPI validation was not shown, so readOnlyRootFilesystem is opt-in.
    const w = workload(render(), AGENTIC_TOOLS);
    expect(w.pod.securityContext).toEqual(NLP_MS_POD_CONTEXT);
    expect(w.pod.containers[0].securityContext).toEqual(AGENTIC_TOOLS_CONTAINER_CONTEXT);
    expect(w.pod.containers[0].securityContext).not.toHaveProperty('readOnlyRootFilesystem');
  });

  test('NET_BIND_SERVICE is added only where the process can use it: no pod that runs non-root adds a capability (PR #588 review)', () => {
    // Shown with docker run, every run with no-new-privileges and net.ipv4.ip_unprivileged_port_start=1024 (a runtime that keeps
    // low ports privileged), a process that binds port 80: root with drop ALL, EACCES; root with drop ALL and NET_BIND_SERVICE
    // added, bound; UID 10001 with drop ALL, EACCES; UID 10001 with NET_BIND_SERVICE added, still EACCES (no ambient
    // capabilities); UID 10001 with the sysctl at 0, bound. So the capability helps an image that runs as root, which is what an
    // image with no user set may be (pluginDefaults, localEmbeddings), and a non-root pod needs the sysctl instead.
    const offenders = workloads(render())
      .filter((w) => w.name !== 'sc-qdrant')
      .flatMap((w) =>
        w.pod.containers
          .filter((c) => ({ ...w.pod.securityContext, ...c.securityContext }) .runAsNonRoot === true)
          .filter((c) => (c.securityContext?.capabilities as { add?: string[] } | undefined)?.add !== undefined)
          .map((c) => `${w.name}/${c.name}`)
      );
    expect(offenders).toEqual([]);
  });

  test.each([USER_PLUGIN, LOCAL_EMBEDDINGS])('%s: no user ID, no read-only root filesystem, nothing the image may not support', (name) => {
    const w = workload(render(), name);
    expect(w.pod.securityContext).toEqual(PLUGIN_POD_CONTEXT);
    expect(w.pod.containers[0].securityContext).toEqual(PLUGIN_CONTAINER_CONTEXT);
    expect(w.pod.securityContext).not.toHaveProperty('runAsUser');
    expect(w.pod.securityContext).not.toHaveProperty('runAsNonRoot');
    expect(w.pod.containers[0].securityContext).not.toHaveProperty('readOnlyRootFilesystem');
  });

  test('an external plugin (an endpoint, no image) renders no pod', () => {
    expect(workloads(render()).map((w) => w.name)).not.toContain('sc-my-external-plugin');
  });

  test('the CNPG Cluster sets no securityContext of its own: the operator applies its restricted one', () => {
    // CloudNativePG's pkg/specs (pods.go GetPodSecurityContext, containers.go GetSecurityContext) default to runAsNonRoot,
    // the postgres user, a read-only root filesystem, no privilege escalation, dropped capabilities and RuntimeDefault seccomp,
    // and a field set on the Cluster replaces the operator's default for that field; the chart sets none.
    const cluster = render().find((doc) => doc.kind === 'Cluster');
    expect(cluster).toBeDefined();
    expect(cluster?.spec?.securityContext).toBeUndefined();
    expect(cluster?.spec?.podSecurityContext).toBeUndefined();
    expect(cluster?.spec?.seccompProfile).toBeUndefined();
  });

});

describe('the vendored Qdrant StatefulSet meets the restricted profile through qdrant.* values (GitHub issue #585)', () => {
  // Shown with `docker run` on qdrant/qdrant:v1.15.5 (the chart's default image, which starts as root): as UID 1000, GID 2000
  // plus group 3000 (what the pod's fsGroup adds), with every capability dropped, no-new-privileges, a read-only root
  // filesystem and Docker's default seccomp profile, Qdrant started, created a collection and a snapshot on a volume owned by
  // root:3000 with the setgid bit (what the kubelet's fsGroup step leaves), and kept the points over a restart. On a fresh
  // volume nothing chowned (root:root, 0755) the same container exits with "Permission denied (os error 13)", which is what the
  // init container was for. As root with every capability dropped that init container's chown fails with "Operation not
  // permitted", so a root init container and the restricted profile exclude each other.
  const subchartDefaults = {
    runAsNonRoot: true,
    runAsUser: 1000,
    runAsGroup: 2000,
    allowPrivilegeEscalation: false,
    privileged: false,
    readOnlyRootFilesystem: true,
  };

  test('the main container keeps the subchart\'s non-root, read-only context and drops every capability', () => {
    const qdrant = container(render(), QDRANT);
    expect(qdrant.securityContext).toEqual({ ...subchartDefaults, capabilities: { drop: ['ALL'] } });
  });

  test('the pod keeps the fsGroup that makes its volumes writable by that user, and uses the runtime default seccomp profile', () => {
    expect(workload(render(), QDRANT).pod.securityContext).toEqual({
      fsGroup: 3000,
      fsGroupChangePolicy: 'Always',
      seccompProfile: { type: 'RuntimeDefault' },
    });
  });

  test('there is no init container: the root ensure-dir-ownership one is off, and the pod relies on fsGroup for its volumes', () => {
    const { pod, claims } = workload(render(), QDRANT);
    expect(pod.initContainers ?? []).toEqual([]);
    // fsGroup applies to the volumes the pod mounts: the data volume is a claim of the StatefulSet, mounted writable.
    expect(claims).toContain('qdrant-storage');
    const mount = pod.containers[0].volumeMounts?.find((m) => m.mountPath === '/qdrant/storage');
    expect(mount?.name).toBe('qdrant-storage');
    expect(mount).not.toHaveProperty('readOnly');
  });

  test('qdrant.updateVolumeFsOwnership=true brings the root init container back, for storage that ignores fsGroup', () => {
    // The opt-in keeps a pod on a volume that no fsGroup step reaches (some NFS and CSI drivers) starting: the init container
    // chowns the volumes to the container's user and the pod's fsGroup. The subchart gives it no securityContext, so with this
    // set the pod no longer meets the restricted profile: the other half of what the test above guards.
    const { pod } = workload(render(['--set', 'qdrant.updateVolumeFsOwnership=true']), QDRANT);
    expect(pod.initContainers?.map((c) => c.name)).toEqual(['ensure-dir-ownership']);
    expect((pod.initContainers?.[0] as Container & { command?: string[] }).command).toEqual([
      'chown', '-R', '1000:3000', '/qdrant/storage', '/qdrant/snapshots',
    ]);
    // The hardening of the main container stays.
    expect(pod.containers[0].securityContext).toMatchObject({ capabilities: { drop: ['ALL'] } });
  });

  test('each field is its own values key: one overridden, the rest stays', () => {
    const docs = render(['--set', 'qdrant.containerSecurityContext.runAsUser=1001', '--set', 'qdrant.podSecurityContext.fsGroup=3001']);
    expect(container(docs, QDRANT).securityContext).toEqual({ ...subchartDefaults, runAsUser: 1001, capabilities: { drop: ['ALL'] } });
    expect(workload(docs, QDRANT).pod.securityContext).toEqual({
      fsGroup: 3001,
      fsGroupChangePolicy: 'Always',
      seccompProfile: { type: 'RuntimeDefault' },
    });
  });

  test('a key set to null is left unset, so a runtime that cannot take the capability drop or the profile can opt out of each', () => {
    // The subchart renders the values with toYaml, so a nulled key comes out as `capabilities: null`, not as no key: the API
    // server reads a null field as unset, the same as an absent one. The chart's own templates drop the key instead.
    const dropNulls = (bag: Bag | undefined): Bag => Object.fromEntries(Object.entries(bag ?? {}).filter(([, value]) => value !== null));
    const docs = render(['--set', 'qdrant.containerSecurityContext.capabilities=null', '--set', 'qdrant.podSecurityContext.seccompProfile=null']);
    expect(dropNulls(container(docs, QDRANT).securityContext)).toEqual(subchartDefaults);
    expect(dropNulls(workload(docs, QDRANT).pod.securityContext)).toEqual({ fsGroup: 3000, fsGroupChangePolicy: 'Always' });
  });

  test('a configured sidecar is rendered as given: the restricted claim holds for the default pod, and a sidecar brings its own context (CR-001)', () => {
    // The subchart inserts `sidecarContainers` verbatim before its own container and applies qdrant.containerSecurityContext to
    // the Qdrant container only, so a sidecar with no context is not restricted, and one with its own keeps it.
    const sidecars = [
      { name: 'bare', image: 'example.com/bare:1' },
      {
        name: 'hardened',
        image: 'example.com/hardened:1',
        securityContext: { allowPrivilegeEscalation: false, runAsNonRoot: true, capabilities: { drop: ['ALL'] } },
      },
    ];
    const docs = render(['--set-json', `qdrant.sidecarContainers=${JSON.stringify(sidecars)}`]);
    const { pod } = workload(docs, QDRANT);
    const byName = (name: string) => pod.containers.find((c) => c.name === name);
    expect(pod.containers.map((c) => c.name).sort()).toEqual(['bare', 'hardened', 'qdrant']);
    expect(byName('bare')?.securityContext).toBeUndefined();
    expect(byName('hardened')?.securityContext).toEqual(sidecars[1].securityContext);
    expect(byName('qdrant')?.securityContext).toEqual({ ...subchartDefaults, capabilities: { drop: ['ALL'] } });
    // The pod-level context still reaches every container, the sidecars included.
    expect(pod.securityContext).toMatchObject({ seccompProfile: { type: 'RuntimeDefault' } });
  });

  test('qdrant.enabled=false renders no Qdrant pod, so an external Qdrant is not the chart\'s to harden', () => {
    const names = workloads(render(['--set', 'qdrant.enabled=false', '--set', 'qdrant.external.url=http://qdrant.example:6333'])).map((w) => w.name);
    expect(names.filter((name) => name.startsWith(QDRANT))).toEqual([]);
  });
});

describe('values override the defaults', () => {
  test('a user and group ID reach every pod built from the nlp-ms image, and no other pod', () => {
    const docs = render(['--set', 'podSecurityContext.runAsUser=20000', '--set', 'podSecurityContext.runAsGroup=20001']);
    for (const { name, pod } of contextsOf(docs, NLP_MS_WORKLOADS)) {
      expect(pod, name).toMatchObject({ runAsNonRoot: true, runAsUser: 20000, runAsGroup: 20001 });
    }
    expect(workload(docs, REDIS).pod.securityContext?.runAsUser).toBe(999);
    expect(workload(docs, AGENTIC_TOOLS).pod.securityContext?.runAsUser).toBe(10001);
  });

  test('a digit string is read as decimal and rendered as a number', () => {
    const docs = render(['--set-string', 'podSecurityContext.runAsUser=020000', '--set-string', 'podSecurityContext.runAsGroup=20001']);
    for (const { name, pod } of contextsOf(docs, NLP_MS_WORKLOADS)) {
      expect(pod, name).toMatchObject({ runAsUser: 20000, runAsGroup: 20001 });
    }
  });

  test('readOnlyRootFilesystem=false reaches every pod built from the nlp-ms image, and no other pod', () => {
    const docs = render(['--set', 'securityContext.readOnlyRootFilesystem=false']);
    for (const { name, container: c } of contextsOf(docs, NLP_MS_WORKLOADS)) {
      expect(c, name).toEqual({ ...NLP_MS_CONTAINER_CONTEXT, readOnlyRootFilesystem: false });
    }
    expect(container(docs, REDIS).securityContext?.readOnlyRootFilesystem).toBe(true);
  });

  test('a key set to null is removed, for a platform that assigns the user ID itself (OpenShift)', () => {
    const noUser = render(['--set', 'podSecurityContext.runAsUser=null', '--set', 'podSecurityContext.runAsGroup=null']);
    for (const { name, pod } of contextsOf(noUser, NLP_MS_WORKLOADS)) {
      expect(pod, name).toEqual({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    }
    const noPodContext = render(['--set', 'podSecurityContext=null']);
    for (const { name, pod, container: c } of contextsOf(noPodContext, NLP_MS_WORKLOADS)) {
      expect(pod, `${name}: pod securityContext`).toBeUndefined();
      expect(c, `${name}: container securityContext`).toEqual(NLP_MS_CONTAINER_CONTEXT);
    }
  });

  test('Redis, local embeddings and each plugin take their own keys', () => {
    const docs = render([
      '--set', 'cache.podSecurityContext.runAsUser=1001',
      '--set', 'cache.securityContext.readOnlyRootFilesystem=false',
      '--set', 'localEmbeddings.podSecurityContext.runAsNonRoot=true',
      '--set', 'localEmbeddings.podSecurityContext.runAsUser=1000',
      '--set', 'plugins.agentic-tools.securityContext.readOnlyRootFilesystem=true',
      '--set', 'plugins.agentic-tools.podSecurityContext.runAsUser=10002',
    ]);
    expect(workload(docs, REDIS).pod.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1001 });
    expect(container(docs, REDIS).securityContext?.readOnlyRootFilesystem).toBe(false);
    expect(workload(docs, LOCAL_EMBEDDINGS).pod.securityContext).toEqual({ ...PLUGIN_POD_CONTEXT, runAsNonRoot: true, runAsUser: 1000 });
    expect(container(docs, AGENTIC_TOOLS).securityContext).toEqual({ ...AGENTIC_TOOLS_CONTAINER_CONTEXT, readOnlyRootFilesystem: true });
    expect(workload(docs, AGENTIC_TOOLS).pod.securityContext).toMatchObject({ runAsUser: 10002 });
    // The nlp-ms image's pods did not change.
    expect(workload(docs, 'sc-nlp-ms').pod.securityContext).toEqual(NLP_MS_POD_CONTEXT);
  });

  test('a plugin that sets part of a context keeps the rest of pluginDefaults: maps merge key by key (PR #588 review)', () => {
    const docs = render(
      [],
      withUserPlugin({
        podSecurityContext: { runAsNonRoot: true, runAsUser: 1234 },
        securityContext: { readOnlyRootFilesystem: true },
      })
    );
    expect(workload(docs, USER_PLUGIN).pod.securityContext).toEqual({ ...PLUGIN_POD_CONTEXT, runAsNonRoot: true, runAsUser: 1234 });
    expect(container(docs, USER_PLUGIN).securityContext).toEqual({ ...PLUGIN_CONTAINER_CONTEXT, readOnlyRootFilesystem: true });
  });

  test('the advised fix for an image that drops privileges, capabilities.add alone, keeps drop ALL and no privilege escalation', () => {
    const docs = render([], withUserPlugin({ securityContext: { capabilities: { add: ['SETUID', 'SETGID'] } } }));
    // A list replaces the default list, so NET_BIND_SERVICE is listed again by whoever needs it.
    expect(container(docs, USER_PLUGIN).securityContext).toEqual({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'], add: ['SETUID', 'SETGID'] },
    });
    expect(workload(docs, USER_PLUGIN).pod.securityContext).toEqual(PLUGIN_POD_CONTEXT);
  });

  test('an empty list clears a default list, and a null removes a default key', () => {
    const noAdd = render([], withUserPlugin({ securityContext: { capabilities: { add: [] } } }));
    expect(container(noAdd, USER_PLUGIN).securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'], add: [] } });
    const nulls = render([], withUserPlugin({ podSecurityContext: { seccompProfile: null }, securityContext: { capabilities: { add: null } } }));
    expect(workload(nulls, USER_PLUGIN).pod.securityContext).toBeUndefined();
    expect(container(nulls, USER_PLUGIN).securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
  });

  test('a flag the plugin sets to false wins over a default of true', () => {
    // Merging with sprig's merge or mergeOverwrite would keep the default: an empty value such as false never overrides.
    const docs = render(
      ['--set', 'pluginDefaults.securityContext.readOnlyRootFilesystem=true', '--set', 'pluginDefaults.podSecurityContext.runAsNonRoot=true'],
      withUserPlugin({ securityContext: { readOnlyRootFilesystem: false }, podSecurityContext: { runAsNonRoot: false } })
    );
    expect(container(docs, USER_PLUGIN).securityContext).toMatchObject({ readOnlyRootFilesystem: false });
    expect(workload(docs, USER_PLUGIN).pod.securityContext).toMatchObject({ runAsNonRoot: false });
  });

  test('the whole context set to null renders none for a plugin, and an empty one renders the defaults', () => {
    const none = render([], withUserPlugin({ podSecurityContext: null, securityContext: null }));
    expect(workload(none, USER_PLUGIN).pod.securityContext).toBeUndefined();
    expect(container(none, USER_PLUGIN).securityContext).toBeUndefined();
    const empty = render([], withUserPlugin({ podSecurityContext: {}, securityContext: {} }));
    expect(workload(empty, USER_PLUGIN).pod.securityContext).toEqual(PLUGIN_POD_CONTEXT);
    expect(container(empty, USER_PLUGIN).securityContext).toEqual(PLUGIN_CONTAINER_CONTEXT);
  });

  test('agentic-tools takes its own defaults from values.yaml, not from pluginDefaults, so it never inherits their capabilities', () => {
    const docs = render(['--set', 'pluginDefaults.securityContext.privileged=false']);
    expect(container(docs, AGENTIC_TOOLS).securityContext).toEqual(AGENTIC_TOOLS_CONTAINER_CONTEXT);
  });

  test('every new key absent still renders, as after `helm upgrade --reuse-values` from a release that predates them', () => {
    // --reuse-values keeps the values of the release you upgrade from, so none of the keys this change adds exist: null
    // removes them the same way. The pods then render as before, with no context and no resources, and the server keeps
    // the emptyDir mounts, which do not depend on a key.
    const absent = [
      'podSecurityContext', 'securityContext', 'pluginDefaults', 'cache.podSecurityContext', 'cache.securityContext',
      'cache.resources', 'auditRetention.resources', 'knowledgeReconcile.resources', 'knowledgeSync.resources',
      'localEmbeddings.podSecurityContext', 'localEmbeddings.securityContext', 'plugins.agentic-tools.podSecurityContext',
      'plugins.agentic-tools.securityContext', 'postgres.resources', 'emptyDirSizeLimit', 'knowledgeSync.tmpSizeLimit',
    ].flatMap((key) => ['--set', `${key}=null`]);
    const docs = render(absent);
    for (const w of workloads(docs).filter((candidate) => candidate.name !== 'sc-qdrant')) {
      expect(w.pod.securityContext, `${w.name}: pod securityContext`).toBeUndefined();
      expect(w.pod.containers[0].securityContext, `${w.name}: container securityContext`).toBeUndefined();
    }
    expect(container(docs, 'sc-nlp-ms-audit-retention').resources).toBeUndefined();
    // Redis is the exception: its requests and limits were fixed in the template before cache.resources, so they stay (PR #588 review).
    expect(container(docs, REDIS).resources).toEqual({ requests: { memory: '128Mi', cpu: '50m' }, limits: { memory: '320Mi', cpu: '250m' } });
    expect(container(docs, 'sc-nlp-ms').volumeMounts?.map((m) => m.mountPath)).toEqual(
      expect.arrayContaining(['/app/sessions', '/app/tmp', '/app/eval', '/tmp'])
    );
  });

  test('the plugin defaults are a values key, and change every plugin that sets none', () => {
    const docs = render(['--set', 'pluginDefaults.securityContext.allowPrivilegeEscalation=true']);
    expect(container(docs, USER_PLUGIN).securityContext).toMatchObject({ allowPrivilegeEscalation: true });
    // agentic-tools and local embeddings carry their own keys, which this does not touch.
    expect(container(docs, AGENTIC_TOOLS).securityContext?.allowPrivilegeEscalation).toBe(false);
  });
});

describe('an invalid value fails the render and names the key', () => {
  const WHOLE = 'must be a whole number from 0 to 2147483647';

  test.each([
    ['abc with --set', ['--set', 'podSecurityContext.runAsUser=abc']],
    ['abc with --set-string', ['--set-string', 'podSecurityContext.runAsUser=abc']],
    ['-1 with --set', ['--set', 'podSecurityContext.runAsUser=-1']],
    ['2.7 with --set', ['--set', 'podSecurityContext.runAsUser=2.7']],
    ['"2.7" with --set-string', ['--set-string', 'podSecurityContext.runAsUser=2.7']],
    ['2147483648 with --set', ['--set', 'podSecurityContext.runAsUser=2147483648']],
    ['true with --set', ['--set', 'podSecurityContext.runAsUser=true']],
  ])('podSecurityContext.runAsUser: refuses %s', (_label, args) => {
    expect(() => render(args)).toThrow(new RegExp(`podSecurityContext\\.runAsUser is .*${WHOLE}`, 's'));
  });

  test.each([
    ['podSecurityContext.runAsGroup', 'abc'],
    ['podSecurityContext.fsGroup', '-5'],
    ['securityContext.runAsUser', 'x'],
    ['cache.podSecurityContext.runAsUser', 'abc'],
    ['cache.securityContext.runAsGroup', '1.5'],
    ['plugins.agentic-tools.podSecurityContext.runAsUser', 'abc'],
    ['plugins.agentic-tools.securityContext.runAsUser', 'abc'],
    ['plugins.my-company-tools.podSecurityContext.runAsUser', 'abc'],
    ['localEmbeddings.podSecurityContext.runAsGroup', 'abc'],
    ['localEmbeddings.securityContext.runAsUser', 'abc'],
  ])('%s=%s is refused at every site that renders it', (key, value) => {
    expect(() => render(['--set', `${key}=${value}`])).toThrow(new RegExp(`${key.replace(/\./g, '\\.')} is .*${WHOLE}`, 's'));
  });

  test.each([
    ['a string', 'securityContext=foo', /securityContext is "foo", but it must be a map/],
    ['a number', 'podSecurityContext=5', /podSecurityContext is 5, but it must be a map/],
    ['a list', 'cache.securityContext[0]=a', /cache\.securityContext is \["a"\], but it must be a map/],
    ['a plugin string', 'plugins.my-company-tools.securityContext=foo', /plugins\.my-company-tools\.securityContext is "foo", but it must be a map/],
    ['a local embeddings string', 'localEmbeddings.podSecurityContext=foo', /localEmbeddings\.podSecurityContext is "foo", but it must be a map/],
    ['pluginDefaults itself a string', 'pluginDefaults=foo', /pluginDefaults is "foo", but it must be a map/],
    ['a plugin default that is a string', 'pluginDefaults.securityContext=foo', /pluginDefaults\.securityContext is "foo", but it must be a map/],
  ])('a securityContext that is %s is refused', (_label, setting, message) => {
    expect(() => render(['--set', setting])).toThrow(message);
  });

  test.each([
    ['securityContext.readOnlyRootFilesystem', 'maybe'],
    ['securityContext.allowPrivilegeEscalation', 'maybe'],
    ['podSecurityContext.runAsNonRoot', 'yes'],
    ['cache.securityContext.privileged', '1'],
    ['plugins.agentic-tools.securityContext.readOnlyRootFilesystem', 'maybe'],
  ])('%s=%s is refused: a flag is true or false', (key, value) => {
    expect(() => render(['--set', `${key}=${value}`])).toThrow(new RegExp(`${key.replace(/\./g, '\\.')} is .*must be true or false`, 's'));
  });

  test('a flag set as the string "false" is refused too: it would render quoted, and Kubernetes rejects a string', () => {
    expect(() => render(['--set-string', 'securityContext.readOnlyRootFilesystem=false'])).toThrow(
      /securityContext\.readOnlyRootFilesystem is "false", but it must be true or false/
    );
  });

  test('runAsUser 0 while runAsNonRoot is true is refused: that pod could never start', () => {
    expect(() => render(['--set', 'podSecurityContext.runAsUser=0'])).toThrow(
      /podSecurityContext\.runAsUser is 0 \(root\), but podSecurityContext\.runAsNonRoot is true/
    );
  });

  test('running as root stays possible on purpose, by setting runAsNonRoot to false as well', () => {
    const docs = render(['--set', 'podSecurityContext.runAsUser=0', '--set', 'podSecurityContext.runAsNonRoot=false']);
    expect(workload(docs, 'sc-nlp-ms-audit-retention-migrate').pod.securityContext).toMatchObject({ runAsNonRoot: false, runAsUser: 0 });
  });
});

describe('runAsUser 0 with runAsNonRoot true is refused across the pod and the container (PR #588 review)', () => {
  test.each([
    ['a container runAsUser 0 under the pod runAsNonRoot', ['--set', 'securityContext.runAsUser=0'], /securityContext\.runAsUser is 0 \(root\), but podSecurityContext\.runAsNonRoot is true/],
    [
      'a pod runAsUser 0 with the container runAsNonRoot',
      ['--set', 'podSecurityContext.runAsUser=0', '--set', 'podSecurityContext.runAsNonRoot=false', '--set', 'securityContext.runAsNonRoot=true'],
      /podSecurityContext\.runAsUser is 0 \(root\), but securityContext\.runAsNonRoot is true/,
    ],
    ['Redis', ['--set', 'cache.securityContext.runAsUser=0'], /cache\.securityContext\.runAsUser is 0 \(root\), but cache\.podSecurityContext\.runAsNonRoot is true/],
    [
      'agentic-tools',
      ['--set', 'plugins.agentic-tools.securityContext.runAsUser=0'],
      /plugins\.agentic-tools\.securityContext\.runAsUser is 0 \(root\), but plugins\.agentic-tools\.podSecurityContext\.runAsNonRoot is true/,
    ],
    [
      'local embeddings',
      ['--set', 'localEmbeddings.podSecurityContext.runAsNonRoot=true', '--set', 'localEmbeddings.securityContext.runAsUser=0'],
      /localEmbeddings\.securityContext\.runAsUser is 0 \(root\), but localEmbeddings\.podSecurityContext\.runAsNonRoot is true/,
    ],
  ])('%s', (_label, args, message) => {
    expect(() => render(args)).toThrow(message);
  });

  test('a user plugin whose own contexts conflict, with the merged pluginDefaults in between', () => {
    const values = withUserPlugin({ podSecurityContext: { runAsNonRoot: true }, securityContext: { runAsUser: 0 } });
    expect(() => render([], values)).toThrow(
      /plugins\.my-company-tools\.securityContext\.runAsUser is 0 \(root\), but plugins\.my-company-tools\.podSecurityContext\.runAsNonRoot is true/
    );
  });

  test('the container may run as root on purpose under a non-root pod, by saying runAsNonRoot false itself', () => {
    const docs = render(['--set', 'securityContext.runAsUser=0', '--set', 'securityContext.runAsNonRoot=false']);
    expect(workload(docs, 'sc-nlp-ms').pod.containers[0].securityContext).toMatchObject({ runAsUser: 0, runAsNonRoot: false });
  });
});

describe('a key set to null is removed whether or not values.yaml defines it (PR #588 review)', () => {
  test('keys with no default: fsGroup and supplementalGroups on the pod context, runAsUser on the container', () => {
    const docs = render([
      '--set', 'podSecurityContext.fsGroup=null',
      '--set', 'podSecurityContext.supplementalGroups=null',
      '--set', 'securityContext.runAsUser=null',
    ]);
    for (const { name, pod, container: c } of contextsOf(docs, NLP_MS_WORKLOADS)) {
      expect(pod, name).toEqual(NLP_MS_POD_CONTEXT);
      expect(c, name).toEqual(NLP_MS_CONTAINER_CONTEXT);
    }
  });

  test('a user plugin overlay that nulls a key a base file set, nested keys too', () => {
    const docs = render(
      [],
      withUserPlugin({ podSecurityContext: { runAsUser: null, runAsNonRoot: true }, securityContext: { capabilities: { drop: null, add: ['SETUID'] } } })
    );
    expect(workload(docs, USER_PLUGIN).pod.securityContext).toEqual({ ...PLUGIN_POD_CONTEXT, runAsNonRoot: true });
    expect(container(docs, USER_PLUGIN).securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { add: ['SETUID'] } });
  });

  test('a whole context of agentic-tools set to null means the plugin defaults; both set to null means none', () => {
    const defaults = render(['--set', 'plugins.agentic-tools.podSecurityContext=null', '--set', 'plugins.agentic-tools.securityContext=null']);
    expect(workload(defaults, AGENTIC_TOOLS).pod.securityContext).toEqual(PLUGIN_POD_CONTEXT);
    expect(container(defaults, AGENTIC_TOOLS).securityContext).toEqual(PLUGIN_CONTAINER_CONTEXT);
    const none = render([
      '--set', 'plugins.agentic-tools.podSecurityContext=null', '--set', 'plugins.agentic-tools.securityContext=null',
      '--set', 'pluginDefaults.podSecurityContext=null', '--set', 'pluginDefaults.securityContext=null',
    ]);
    expect(workload(none, AGENTIC_TOOLS).pod.securityContext).toBeUndefined();
    expect(container(none, AGENTIC_TOOLS).securityContext).toBeUndefined();
  });
});

describe('a platform that assigns the user IDs itself (PR #588 review)', () => {
  test('the documented nulls leave no fixed user, group or fsGroup ID on any pod the chart renders but the Qdrant subchart\'s', () => {
    const docs = render([
      '--set', 'podSecurityContext.runAsUser=null',
      '--set', 'podSecurityContext.runAsGroup=null',
      '--set', 'cache.podSecurityContext.runAsUser=null',
      '--set', 'plugins.agentic-tools.podSecurityContext.runAsUser=null',
      '--set', 'plugins.agentic-tools.podSecurityContext.runAsGroup=null',
    ]);
    const fixed = workloads(docs)
      .filter((w) => !w.name.startsWith('sc-qdrant'))
      .flatMap((w) => [
        ...['runAsUser', 'runAsGroup', 'fsGroup'].filter((key) => w.pod.securityContext?.[key] !== undefined).map((key) => `${w.name}: pod ${key}`),
        ...allContainers(w.pod).flatMap(({ container: c }) =>
          ['runAsUser', 'runAsGroup'].filter((key) => c.securityContext?.[key] !== undefined).map((key) => `${w.name}/${c.name}: ${key}`)
        ),
      ]);
    expect(fixed).toEqual([]);
    // What stays is the platform-neutral part.
    expect(workload(docs, REDIS).pod.securityContext).toEqual({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    expect(workload(docs, AGENTIC_TOOLS).pod.securityContext).toEqual({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
  });
});

describe('resources', () => {
  const server = {
    requests: { memory: '512Mi', cpu: '200m', 'ephemeral-storage': '256Mi' },
    limits: { memory: '2Gi', cpu: '1000m', 'ephemeral-storage': '3Gi' },
  };
  const retention = { requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '500m', memory: '512Mi' } };
  const reconcile = { requests: { cpu: '50m', memory: '128Mi' }, limits: { cpu: '500m', memory: '1Gi' } };
  const sync = {
    requests: { cpu: '100m', memory: '256Mi', 'ephemeral-storage': '256Mi' },
    limits: { cpu: '1000m', memory: '1Gi', 'ephemeral-storage': '3Gi' },
  };
  const redis = { requests: { memory: '128Mi', cpu: '50m' }, limits: { memory: '320Mi', cpu: '250m' } };
  const agenticTools = { requests: { memory: '128Mi', cpu: '100m' }, limits: { memory: '512Mi', cpu: '500m' } };

  test.each([
    ['sc-nlp-ms', server],
    ['sc-nlp-ms-audit-retention', retention],
    ['sc-nlp-ms-audit-retention-migrate', retention],
    ['sc-nlp-ms-kb-reconcile', reconcile],
    ['sc-nlp-ms-kb-sync-docs', sync],
    ['sc-nlp-ms-kb-sync-docs-init', sync],
    [REDIS, redis],
    [AGENTIC_TOOLS, agenticTools],
  ])('%s: the default requests and limits', (name, expected) => {
    expect(container(render(), name).resources).toEqual(expected);
  });

  test('every pod the chart owns has both requests and limits, for cpu and memory, with requests no higher than limits', () => {
    for (const name of [...NLP_MS_WORKLOADS, REDIS, AGENTIC_TOOLS]) {
      const { requests, limits } = container(render(), name).resources ?? {};
      for (const resource of ['cpu', 'memory']) {
        expect(requests?.[resource], `${name}: requests.${resource}`).toBeDefined();
        expect(limits?.[resource], `${name}: limits.${resource}`).toBeDefined();
        expect(quantity(requests?.[resource] ?? '0'), `${name}: ${resource} request within its limit`).toBeLessThanOrEqual(
          quantity(limits?.[resource] ?? '0')
        );
      }
    }
  });

  test('auditRetention.resources reaches the retention CronJob and the migrate Job, and keeps the other defaults', () => {
    const docs = render(['--set', 'auditRetention.resources.limits.memory=768Mi', '--set', 'auditRetention.resources.requests.cpu=75m']);
    const expected = { requests: { cpu: '75m', memory: '128Mi' }, limits: { cpu: '500m', memory: '768Mi' } };
    expect(container(docs, 'sc-nlp-ms-audit-retention').resources).toEqual(expected);
    expect(container(docs, 'sc-nlp-ms-audit-retention-migrate').resources).toEqual(expected);
    expect(container(docs, 'sc-nlp-ms-kb-reconcile').resources).toEqual(reconcile);
  });

  test('the migrate Job keeps its resources when audit retention is off, as it keeps its securityContext', () => {
    const docs = render(['--set', 'auditRetention.enabled=false']);
    expect(container(docs, 'sc-nlp-ms-audit-retention-migrate').resources).toEqual(retention);
  });

  test('knowledgeReconcile.resources and knowledgeSync.resources reach their pods', () => {
    const docs = render(['--set', 'knowledgeReconcile.resources.limits.memory=2Gi', '--set', 'knowledgeSync.resources.limits.cpu=2']);
    expect(container(docs, 'sc-nlp-ms-kb-reconcile').resources).toEqual({ ...reconcile, limits: { cpu: '500m', memory: '2Gi' } });
    for (const name of ['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init']) {
      expect(container(docs, name).resources).toEqual({ ...sync, limits: { ...sync.limits, cpu: 2 } });
    }
  });

  test('cache.resources absent (a release upgraded with --reuse-values from before it) keeps the numbers the Redis template fixed (PR #588 review)', () => {
    expect(container(render(['--set', 'cache.resources=null']), REDIS).resources).toEqual(redis);
  });

  test('those fallback numbers are the defaults in values.yaml: one set of numbers, kept in step', () => {
    const values = yaml.load(fs.readFileSync(path.join(__dirname, '../../../charts/values.yaml'), 'utf-8')) as { cache: { resources: Resources } };
    expect(container(render(['--set', 'cache.resources=null']), REDIS).resources).toEqual(values.cache.resources);
  });

  test('an emptied cache.resources map still renders no resources: the map is there, empty, so it is not absent', () => {
    const docs = render(['--set', 'cache.resources.requests=null', '--set', 'cache.resources.limits=null']);
    expect(container(docs, REDIS).resources).toBeUndefined();
  });

  test('cache.resources replaces the numbers that used to be fixed in the Redis template', () => {
    const docs = render(['--set', 'cache.resources.limits.memory=512Mi']);
    expect(container(docs, REDIS).resources).toEqual({ ...redis, limits: { memory: '512Mi', cpu: '250m' } });
  });

  test('postgres.resources is an option for the CNPG pods: nothing by default, passed to the Cluster when set', () => {
    expect(render().find((doc) => doc.kind === 'Cluster')?.spec?.resources).toBeUndefined();
    const docs = render(['--set', 'postgres.resources.requests.memory=1Gi', '--set', 'postgres.resources.limits.memory=1Gi']);
    expect(docs.find((doc) => doc.kind === 'Cluster')?.spec?.resources).toEqual({ requests: { memory: '1Gi' }, limits: { memory: '1Gi' } });
  });

  test('an emptied resources map renders no resources block rather than an empty one', () => {
    const docs = render(['--set', 'auditRetention.resources.requests=null', '--set', 'auditRetention.resources.limits=null']);
    expect(container(docs, 'sc-nlp-ms-audit-retention').resources).toBeUndefined();
  });
});

describe('the emptyDirs and the ephemeral storage are bounded (SonarCloud "Specify a storage limit for this container", PR #588 review)', () => {
  const sizeLimits = (pod: PodSpec) => Object.fromEntries((pod.volumes ?? []).filter((v) => v.emptyDir).map((v) => [v.name, v.emptyDir?.sizeLimit]));
  const SERVER_SIZE_LIMITS = { sessions: '256Mi', 'app-tmp': '1Gi', 'app-eval': '256Mi', tmp: '256Mi' };

  test('every emptyDir of every pod the chart renders has a sizeLimit, but the two the vendored Qdrant subchart adds', () => {
    // qdrant-snapshots and qdrant-init come from the subchart's StatefulSet, which writes both as `emptyDir: {}` and has no
    // value for a size: an accepted gap (GitHub issue #612). They are bounded as part of their Pod instead (a test below).
    const unbounded = workloads(render()).flatMap((w) =>
      (w.pod.volumes ?? []).filter((v) => v.emptyDir && !v.emptyDir.sizeLimit).map((v) => `${w.kind}/${w.name}: ${v.name}`)
    );
    expect([...unbounded].sort()).toEqual(['StatefulSet/sc-qdrant: qdrant-init', 'StatefulSet/sc-qdrant: qdrant-snapshots']);
  });

  test('the defaults: the server 256Mi of sessions, 1Gi of debug files, 256Mi of datasets and /tmp; each KB-sync clone 2Gi', () => {
    // One version-tool session file is 3173 bytes and nothing prunes them (about 84000 calls in 256Mi). A debug prompt and
    // response pair is a few tens of KB (the largest prompt template is 22 KB), written only with DEBUG_NLP_MS=true. The server
    // writes nothing to /tmp. A KB-sync clone is the whole repository at depth 1. Past a limit the pod is evicted and its
    // emptyDirs are empty again, so the numbers are bounds for a runaway, not expected use.
    expect(sizeLimits(workload(render(), 'sc-nlp-ms').pod)).toEqual(SERVER_SIZE_LIMITS);
    for (const name of ['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init']) {
      expect(sizeLimits(workload(render(), name).pod), name).toEqual({ tmp: '2Gi' });
    }
  });

  test('every container that mounts an emptyDir has an ephemeral-storage request and limit, and the limit covers its emptyDirs', () => {
    const missing: string[] = [];
    for (const w of workloads(render())) {
      const limits = Object.fromEntries((w.pod.volumes ?? []).filter((v) => v.emptyDir).map((v) => [v.name, v.emptyDir?.sizeLimit]));
      for (const { container: c } of allContainers(w.pod)) {
        const mounted = (c.volumeMounts ?? []).map((m) => m.name).filter((name) => name in limits);
        if (mounted.length === 0) continue;
        const request = c.resources?.requests?.['ephemeral-storage'];
        const limit = c.resources?.limits?.['ephemeral-storage'];
        if (!request || !limit) {
          missing.push(`${w.name}/${c.name}: no ephemeral-storage request and limit`);
          continue;
        }
        const total = mounted.reduce((sum, name) => sum + quantity(limits[name] ?? '0'), 0);
        // The pod is evicted when its containers' files, logs and emptyDirs pass the limit: it must not trip before a volume's own.
        if (quantity(limit) < total) missing.push(`${w.name}/${c.name}: limit ${limit} is below its emptyDirs, ${total} bytes`);
        if (quantity(request) > quantity(limit)) missing.push(`${w.name}/${c.name}: request ${request} above limit ${limit}`);
      }
    }
    // The container of the vendored Qdrant StatefulSet mounts the two emptyDirs the subchart leaves without a size. It gets its
    // request and limit from qdrant.resources (GitHub issue #612), so nothing is missing. Its other container, the root init
    // container ensure-dir-ownership, is off (#585), and has no limit of its own when it is switched on.
    expect(missing).toEqual([]);
  });

  test('the Qdrant container has an ephemeral-storage request of 512Mi and a limit of 2Gi by default, and no cpu or memory (GitHub issue #612)', () => {
    expect(container(render(), QDRANT).resources).toEqual({
      requests: { 'ephemeral-storage': '512Mi' },
      limits: { 'ephemeral-storage': '2Gi' },
    });
  });

  test('an emptyDir with no sizeLimit is bounded as part of its Pod: the kubelet counts it against the sum of the containers\' limits', () => {
    // Kubernetes, "Local ephemeral storage": "the sum of the local ephemeral storage usage from all containers and also the
    // Pod's emptyDir volumes" is compared with "an overall Pod storage limit" that sums "the limits for the containers in that
    // Pod". An emptyDir is not counted against one container's own limit, so a volume with no size of its own is bounded by
    // that sum, and this pod's sum is the qdrant container's limit (GitHub issue #612).
    const podLimit = (pod: PodSpec) => pod.containers.reduce((sum, c) => sum + quantity(c.resources?.limits?.['ephemeral-storage'] ?? '0'), 0);
    const unbounded = workloads(render()).filter((w) => (w.pod.volumes ?? []).some((v) => v.emptyDir && !v.emptyDir.sizeLimit));
    for (const w of unbounded) expect(podLimit(w.pod), `${w.name}: the sum of its containers' ephemeral-storage limits`).toBeGreaterThan(0);
    expect(podLimit(workload(render(), QDRANT).pod)).toBe(quantity('2Gi'));
  });

  test('qdrant.resources merges into that default key by key: one number changed, cpu and memory added beside it', () => {
    const docs = render([
      '--set', 'qdrant.resources.limits.ephemeral-storage=4Gi',
      '--set', 'qdrant.resources.limits.memory=2Gi',
      '--set', 'qdrant.resources.requests.cpu=500m',
    ]);
    expect(container(docs, QDRANT).resources).toEqual({
      requests: { 'ephemeral-storage': '512Mi', cpu: '500m' },
      limits: { 'ephemeral-storage': '4Gi', memory: '2Gi' },
    });
  });

  test.each([
    ['both keys', ['--set', 'qdrant.resources.requests=null', '--set', 'qdrant.resources.limits=null']],
    ['the whole map', ['--set', 'qdrant.resources=null']],
  ])('null opts out (%s): nothing but nulls is rendered, which the API server reads as no resources, as the subchart ships it', (_label, args) => {
    // The subchart renders its values with toYaml, so a nulled key comes out as `limits: null`, not as no key (as for the
    // security contexts above).
    const rendered = container(render(args), QDRANT).resources;
    expect(Object.values(rendered ?? {}).filter((value) => value !== null)).toEqual([]);
  });

  test('the sizes are values: emptyDirSizeLimit for the server, knowledgeSync.tmpSizeLimit for the clones, resources for the pod', () => {
    const docs = render([
      '--set', 'emptyDirSizeLimit.app-tmp=4Gi',
      '--set', 'knowledgeSync.tmpSizeLimit=5Gi',
      '--set', 'resources.limits.ephemeral-storage=8Gi',
      '--set', 'knowledgeSync.resources.limits.ephemeral-storage=9Gi',
    ]);
    expect(sizeLimits(workload(docs, 'sc-nlp-ms').pod)).toEqual({ ...SERVER_SIZE_LIMITS, 'app-tmp': '4Gi' });
    expect(container(docs, 'sc-nlp-ms').resources?.limits?.['ephemeral-storage']).toBe('8Gi');
    for (const name of ['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init']) {
      expect(sizeLimits(workload(docs, name).pod), name).toEqual({ tmp: '5Gi' });
      expect(container(docs, name).resources?.limits?.['ephemeral-storage'], name).toBe('9Gi');
    }
  });

  test('a size may be a number of bytes, which renders as the quantity it is', () => {
    expect(sizeLimits(workload(render(['--set', 'emptyDirSizeLimit.tmp=1073741824']), 'sc-nlp-ms').pod).tmp).toBe('1073741824');
  });

  // CR-013 (PR #588 review). Helm gives a template a number from a values file or from --set-json as a float64, and a float64
  // of 1000000 or more prints in exponent form (1.073741824e+09), which is no size. --set gives an int64 and --set-string a
  // string, which is all the test above can see. A number of bytes renders as the quantity it is, whichever way it is given.
  test.each([
    ['1073741824, one Gi', 1073741824, '1073741824'],
    ['1000000, the first that prints in exponent form', 1000000, '1000000'],
    ['999999, the last that does not', 999999, '999999'],
  ])('a number of bytes in a values file renders as the quantity it is: %s', (_label, bytes, rendered) => {
    const docs = render([], withValues({ emptyDirSizeLimit: { tmp: bytes } }));
    expect(sizeLimits(workload(docs, 'sc-nlp-ms').pod)).toEqual({ ...SERVER_SIZE_LIMITS, tmp: rendered });
  });

  test('knowledgeSync.tmpSizeLimit as a number of bytes in a values file reaches both KB-sync pods', () => {
    const docs = render([], withValues({ knowledgeSync: { tmpSizeLimit: 2147483648 } }));
    for (const name of ['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init']) {
      expect(sizeLimits(workload(docs, name).pod), name).toEqual({ tmp: '2147483648' });
    }
  });

  test.each([
    ['--set-json', ['--set-json', 'emptyDirSizeLimit.tmp=1073741824']],
    ['--set', ['--set', 'emptyDirSizeLimit.tmp=1073741824']],
    ['--set-string', ['--set-string', 'emptyDirSizeLimit.tmp=1073741824']],
  ])('a number of bytes given with %s renders as the quantity it is', (_flag, args) => {
    expect(sizeLimits(workload(render(args), 'sc-nlp-ms').pod).tmp).toBe('1073741824');
  });

  test('knowledgeSync.tmpSizeLimit given with --set-json as a number of bytes renders as the quantity it is', () => {
    const docs = render(['--set-json', 'knowledgeSync.tmpSizeLimit=2147483648']);
    expect(sizeLimits(workload(docs, 'sc-nlp-ms-kb-sync-docs').pod)).toEqual({ tmp: '2147483648' });
  });

  test.each([
    ['a word', 'lots'],
    ['a negative number of bytes', -1073741824],
    ['a flag', true],
    ['a list', [1073741824]],
  ])('%s in a values file is still refused, and the message names the key', (_label, value) => {
    expect(() => render([], withValues({ emptyDirSizeLimit: { tmp: value } }))).toThrow(
      /emptyDirSizeLimit\.tmp is .*must be a size such as 256Mi or 1Gi/s
    );
    expect(() => render([], withValues({ knowledgeSync: { tmpSizeLimit: value } }))).toThrow(
      /knowledgeSync\.tmpSizeLimit is .*must be a size such as 256Mi or 1Gi/s
    );
  });

  test('a flag or a word given with --set-json is still refused, and the message names the key', () => {
    expect(() => render(['--set-json', 'emptyDirSizeLimit.app-eval=true'])).toThrow(/emptyDirSizeLimit\.app-eval is true, but it must be a size/s);
    expect(() => render(['--set-json', 'knowledgeSync.tmpSizeLimit="2GB"'])).toThrow(/knowledgeSync\.tmpSizeLimit is "2GB", but it must be a size/s);
  });

  test('a size set to null leaves that emptyDir without a limit, the way to opt out', () => {
    const docs = render(['--set', 'emptyDirSizeLimit.sessions=null', '--set', 'knowledgeSync.tmpSizeLimit=null']);
    expect(sizeLimits(workload(docs, 'sc-nlp-ms').pod)).toEqual({ ...SERVER_SIZE_LIMITS, sessions: undefined });
    expect(sizeLimits(workload(docs, 'sc-nlp-ms-kb-sync-docs').pod)).toEqual({ tmp: undefined });
  });

  test.each([
    ['emptyDirSizeLimit.tmp', 'lots'],
    ['emptyDirSizeLimit.sessions', '-1Gi'],
    ['emptyDirSizeLimit.app-tmp', '1 Gi'],
    ['knowledgeSync.tmpSizeLimit', '2GB'],
  ])('%s=%s is refused and the message names the key', (key, value) => {
    expect(() => render(['--set-string', `${key}=${value}`])).toThrow(
      new RegExp(`${key.replace(/[.-]/g, (c) => `\\${c}`)} is .*must be a size such as 256Mi or 1Gi`, 's')
    );
  });

  test('old values without the new keys still render the emptyDirs, unbounded as before (a release upgraded with --reuse-values)', () => {
    const docs = render(['--set', 'emptyDirSizeLimit=null', '--set', 'knowledgeSync.tmpSizeLimit=null']);
    for (const name of ['sc-nlp-ms', 'sc-nlp-ms-kb-sync-docs']) {
      expect(Object.values(sizeLimits(workload(docs, name).pod)).every((limit) => limit === undefined), name).toBe(true);
    }
  });
});

describe('the server pod does not keep a Cluster Autoscaler from scaling its node down (PR #588 review)', () => {
  const ANNOTATION = 'cluster-autoscaler.kubernetes.io/safe-to-evict-local-volumes';

  test('the emptyDirs are scratch space, and the pod says so by name', () => {
    const { pod, annotations } = workload(render(), 'sc-nlp-ms');
    const emptyDirs = (pod.volumes ?? []).filter((v) => v.emptyDir).map((v) => v.name);
    expect(emptyDirs).toEqual(['sessions', 'app-tmp', 'app-eval', 'tmp']);
    expect(annotations[ANNOTATION]).toBe(emptyDirs.join(','));
  });

  test('the global annotations are kept next to it', () => {
    const { annotations } = workload(render(['--set', 'annotations.team=platform']), 'sc-nlp-ms');
    expect(annotations).toMatchObject({ team: 'platform', [ANNOTATION]: 'sessions,app-tmp,app-eval,tmp' });
  });

  test('the Jobs are not marked: an autoscaler that evicted a running hook Job would fail the release', () => {
    for (const name of ['sc-nlp-ms-kb-sync-docs', 'sc-nlp-ms-kb-sync-docs-init']) {
      expect(workload(render(), name).annotations, name).not.toHaveProperty([ANNOTATION]);
    }
  });
});
