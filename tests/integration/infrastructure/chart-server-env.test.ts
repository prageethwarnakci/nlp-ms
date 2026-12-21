/**
 * `extraEnv` over a variable the chart sets, on a real API server and kubelet (GitHub #733).
 *
 * The server Deployment held such a name twice, and `helm upgrade`, which merges `env` by name, then failed or silently lost the
 * variable. Each upgrade test installs a release of its own, in a namespace of its own, with `replicaCount: 0` (only the objects are
 * under test, so no image is needed). The release from before the change is tests/integration/fixtures/chart-env-before-733.
 *
 * The last test runs the server, with the image of the release the test cluster runs, and reads what the server process was given: a
 * missing `optional` reference must leave it the chart's value, which only a kubelet can show.
 *
 * What the chart renders for each kind of entry is in tests/unit/helm/server-env-overrides.test.ts.
 * Entries are compared with `toEqual`, not `toMatchObject`: a second entry of a name, or a `value` that stayed behind, must fail.
 * Every credential here is made up.
 */

import { execFileSync } from 'child_process';
import * as yaml from 'js-yaml';
import { afterAll, describe, expect, test } from 'vitest';

const KUBECONFIG = process.env.KUBECONFIG as string;
const CHART = './charts';
const LEGACY_CHART = './tests/integration/fixtures/chart-env-before-733';
/** The namespace and the name of the release the test cluster runs. */
const DEPLOYED = 'nlp-ms';
const RUN = `${process.pid}-${Date.now().toString(36)}`;
const TIMEOUT_MS = 300_000;

const THRESHOLD = 'KNOWLEDGE_SIMILARITY_THRESHOLD';
const AI_KEY = 'AI_PROVIDER_KEY';
const AUTH = 'NLP_MS_AUTH_TOKEN';

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}

interface Container {
  name: string;
  image: string;
  imagePullPolicy?: string;
  env: EnvVar[];
}

interface Deployment {
  spec: { template: { spec: { containers: Container[] } } };
}

function sh(command: string, args: string[], input?: string): string {
  return execFileSync(command, [`--kubeconfig=${KUBECONFIG}`, ...args], { encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 180_000 });
}

const literal = (name: string, value: string): EnvVar => ({ name, value });
const fromSecret = (name: string, secretName: string, key: string, optional = true): EnvVar => ({
  name,
  valueFrom: { secretKeyRef: { name: secretName, key, optional } },
});

/** What the chart gives these three with the values below. */
const CHART_THRESHOLD = literal(THRESHOLD, '0.9');
const CHART_AI_KEY = fromSecret(AI_KEY, 'nlp-ms-secrets', 'ai-provider-key');
const CHART_AUTH = fromSecret(AUTH, 'nlp-ms-secrets', 'auth-token');
/** The env of a release from before the change without an override. */
const BEFORE = [CHART_THRESHOLD, CHART_AI_KEY, CHART_AUTH];

/** The values of a release of this chart that needs no database, vector store or plugin. */
function chartValues(extraEnv: EnvVar[], more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    replicaCount: 0,
    extraEnv,
    postgres: { enabled: false },
    cache: { enabled: false, external: { url: 'redis://redis.example.invalid:6379' } },
    qdrant: { enabled: false, external: { url: 'http://qdrant.example.invalid:6333' } },
    knowledgeReconcile: { enabled: false },
    plugins: { 'agentic-tools': { enabled: false } },
    ...more,
  };
}

/** One release in one namespace of its own, named after the scenario and this run. */
function release(scenario: string) {
  const name = `se-${scenario}-${RUN}`;
  const inNamespace = ['--namespace', name];
  const kubectl = (args: string[]) => sh('kubectl', [...inNamespace, ...args]);
  const helmApply = (chart: string, values: Record<string, unknown>): void => {
    sh('helm', [...inNamespace, 'upgrade', '--install', name, chart, '--create-namespace', '-f', '-'], yaml.dump(values));
  };
  const container = (): Container =>
    (JSON.parse(kubectl(['get', 'deployment', `${name}-nlp-ms`, '-o', 'json'])) as Deployment).spec.template.spec.containers[0];
  return {
    name,
    kubectl,
    container,
    /** A release from before the change, its env exactly as given. */
    before(env: EnvVar[]): void {
      helmApply(LEGACY_CHART, { env });
    },
    /** `helm upgrade --install` of the current chart. */
    apply(extraEnv: EnvVar[], more: Record<string, unknown> = {}): void {
      helmApply(CHART, chartValues(extraEnv, more));
    },
    rollback(revision: number): void {
      sh('helm', [...inNamespace, 'rollback', name, String(revision)]);
    },
    /** Every entry of each name, as the API server stores them, and the names it holds more than once. */
    env(): { threshold: EnvVar[]; aiKey: EnvVar[]; auth: EnvVar[]; repeated: string[] } {
      const env = container().env;
      const of = (wanted: string) => env.filter(entry => entry.name === wanted);
      const all = env.map(entry => entry.name);
      return {
        threshold: of(THRESHOLD),
        aiKey: of(AI_KEY),
        auth: of(AUTH),
        repeated: [...new Set(all.filter((entry, index) => all.indexOf(entry) !== index))],
      };
    },
    delete(): void {
      try {
        sh('helm', [...inNamespace, 'uninstall', name, '--ignore-not-found']);
      } finally {
        sh('kubectl', ['delete', 'namespace', name, '--ignore-not-found', '--wait=false']);
      }
    },
  };
}

const releases: ReturnType<typeof release>[] = [];
function ownRelease(scenario: string) {
  const created = release(scenario);
  releases.push(created);
  return created;
}

const once = (threshold: EnvVar, aiKey: EnvVar = CHART_AI_KEY, auth: EnvVar = CHART_AUTH) => ({
  threshold: [threshold],
  aiKey: [aiKey],
  auth: [auth],
  repeated: [],
});

describe.concurrent('extraEnv over a variable the chart sets (#733)', () => {
  // Every release is attempted, whatever failed before it: the cluster may be reused.
  afterAll(() => {
    const failures: string[] = [];
    for (const created of releases) {
      try {
        created.delete();
      } catch (error) {
        failures.push(String(error));
      }
    }
    if (failures.length > 0) throw new Error(`Could not remove every test release:\n${failures.join('\n')}`);
  }, TIMEOUT_MS);

  test('a release installed with the name twice upgrades and keeps the override, and a later change applies', () => {
    const installed = ownRelease('installed');
    const override = literal(THRESHOLD, '0.77');
    installed.before([...BEFORE, override]);
    // The control: before the upgrade the name is there twice.
    expect(installed.env().threshold).toEqual([CHART_THRESHOLD, override]);

    installed.apply([override]);
    expect(installed.env()).toEqual(once(override));

    installed.apply([override], { ai: { model: 'made-up-model' } });
    expect(installed.env()).toEqual(once(override));
  }, TIMEOUT_MS);

  test('a release whose override was added by an upgrade upgrades and gets the override', () => {
    const added = ownRelease('added');
    const override = literal(THRESHOLD, '0.77');
    added.before(BEFORE);
    added.before([...BEFORE, override]);

    added.apply([override]);

    expect(added.env()).toEqual(once(override));
  }, TIMEOUT_MS);

  test('an override equal to the chart value is not lost by the upgrade', () => {
    const equal = ownRelease('equal');
    equal.before([...BEFORE, CHART_THRESHOLD]);

    equal.apply([CHART_THRESHOLD]);

    expect(equal.env()).toEqual(once(CHART_THRESHOLD));
  }, TIMEOUT_MS);

  test('overrides removed in the same upgrade leave the chart entries', () => {
    const removed = ownRelease('removed');
    removed.before([...BEFORE, literal(THRESHOLD, '0.77'), fromSecret(AI_KEY, 'theirs', 'llm')]);

    removed.apply([]);

    expect(removed.env()).toEqual(once(CHART_THRESHOLD));
  }, TIMEOUT_MS);

  test('a rollback to the release from before is accepted, and so is the next upgrade', () => {
    const rolled = ownRelease('rolled');
    const override = literal(THRESHOLD, '0.77');
    rolled.before([...BEFORE, override]);
    rolled.apply([override]);

    rolled.rollback(1);
    expect(rolled.env().threshold).toEqual([CHART_THRESHOLD, override]);

    rolled.apply([override]);
    expect(rolled.env()).toEqual(once(override));
  }, TIMEOUT_MS);

  test('overrides added, changed and removed by upgrade are each applied', () => {
    const changed = ownRelease('changed');
    changed.apply([]);
    expect(changed.env()).toEqual(once(CHART_THRESHOLD));

    const key = literal(AI_KEY, 'made-up-key');
    changed.apply([key]);
    expect(changed.env()).toEqual(once(CHART_THRESHOLD, key));
    changed.apply([]);
    expect(changed.env()).toEqual(once(CHART_THRESHOLD));
    changed.apply([key]);
    expect(changed.env()).toEqual(once(CHART_THRESHOLD, key));

    // A literal over a secretKeyRef of the chart, then an upgrade that changes no env entry.
    const token = literal(AUTH, 'made-up-token');
    changed.apply([token]);
    changed.apply([token], { annotations: { 'example.invalid/touched': 'yes' } });
    expect(changed.env()).toEqual(once(CHART_THRESHOLD, CHART_AI_KEY, token));

    const optional = [fromSecret(THRESHOLD, 'theirs', 'threshold'), fromSecret(AUTH, 'theirs', 'token')];
    changed.apply(optional);
    expect(changed.env()).toEqual(once(optional[0], CHART_AI_KEY, optional[1]));
    // The chart value kept under an optional reference is in a Secret of the release, which leaves with the override.
    const defaults = (): string => changed.kubectl(['get', 'secret', `${changed.name}-nlp-ms-env-defaults`, '--ignore-not-found', '-o', 'name']).trim();
    expect(defaults()).toBe(`secret/${changed.name}-nlp-ms-env-defaults`);

    changed.apply([]);
    expect(changed.env()).toEqual(once(CHART_THRESHOLD));
    expect(defaults()).toBe('');
  }, TIMEOUT_MS);

  test('a missing optional reference leaves the server process the chart value, and one that is there wins', () => {
    const deployed = (JSON.parse(sh('kubectl', ['--namespace', DEPLOYED, 'get', 'deployment', DEPLOYED, '-o', 'json'])) as Deployment).spec
      .template.spec.containers[0];
    const [repository, tag] = [deployed.image.slice(0, deployed.image.lastIndexOf(':')), deployed.image.slice(deployed.image.lastIndexOf(':') + 1)];
    const running = ownRelease('running');
    const values = {
      replicaCount: 1,
      image: { repository, tag, pullPolicy: deployed.imagePullPolicy },
      resources: { requests: { cpu: '20m', memory: '256Mi' } },
      secrets: { aiProviderKey: 'made-up-chart-key', auth: { token: 'made-up-chart-token' } },
    };
    /** What the server process (PID 1) was started with: the start script's work included, which `kubectl exec env` would not show. */
    const processEnv = (): Record<string, string> => {
      running.kubectl(['rollout', 'status', `deployment/${running.name}-nlp-ms`, '--timeout=150s']);
      // The pod of this rollout: `exec deployment/...` could pick the one that is still terminating.
      const selector = `app.kubernetes.io/instance=${running.name},app.kubernetes.io/component=server`;
      const pods = (JSON.parse(running.kubectl(['get', 'pods', '-l', selector, '-o', 'json'])) as { items: { metadata: { name: string; deletionTimestamp?: string } }[] }).items;
      const [pod] = pods.filter(item => !item.metadata.deletionTimestamp);
      const environ = running.kubectl(['exec', pod.metadata.name, '--', 'cat', '/proc/1/environ']);
      return Object.fromEntries(
        environ.split('\0').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
      );
    };
    const missing = [
      // Listed before the override, so the kubelet expands it while the chart value is there only through envFrom.
      literal('THRESHOLD_COPY', `$(${THRESHOLD})`),
      // An earlier literal of extraEnv under an optional reference is kept the same way.
      literal('MY_SETTING', 'made-up-setting'),
      // Listed between the literal and the optional reference, it saw the literal before the change and still does.
      literal('SETTING_COPY', '$(MY_SETTING)'),
      fromSecret('MY_SETTING', 'absent', 'setting'),
      fromSecret(THRESHOLD, 'absent', 'threshold'),
      fromSecret(AI_KEY, 'absent', 'key'),
      fromSecret(AUTH, 'absent', 'token'),
    ];

    running.apply(missing, values);
    const withoutSecret = processEnv();
    expect({ threshold: withoutSecret[THRESHOLD], aiKey: withoutSecret[AI_KEY], auth: withoutSecret[AUTH] }).toEqual({
      threshold: '0.9',
      aiKey: 'made-up-chart-key',
      auth: 'made-up-chart-token',
    });
    expect({ copy: withoutSecret.THRESHOLD_COPY, setting: withoutSecret.MY_SETTING, settingCopy: withoutSecret.SETTING_COPY }).toEqual({
      copy: '0.9',
      setting: 'made-up-setting',
      settingCopy: 'made-up-setting',
    });
    expect(Object.keys(withoutSecret).filter(key => key.startsWith('NLP_MS_FALLBACK_'))).toEqual([]);
    expect(running.env().repeated).toEqual([]);

    running.kubectl(['create', 'secret', 'generic', 'theirs', '--from-literal=threshold=0.5', '--from-literal=token=made-up-their-token']);
    running.apply(
      [fromSecret(THRESHOLD, 'theirs', 'threshold'), fromSecret(AI_KEY, 'absent', 'key'), fromSecret(AUTH, 'theirs', 'token')],
      values
    );
    const withSecret = processEnv();
    expect({ threshold: withSecret[THRESHOLD], aiKey: withSecret[AI_KEY], auth: withSecret[AUTH] }).toEqual({
      threshold: '0.5',
      aiKey: 'made-up-chart-key',
      auth: 'made-up-their-token',
    });

    // An override that extends the Secret-backed value still gets it, as it did when the chart listed the name twice.
    running.apply([literal(AUTH, `$(${AUTH})-suffix`)], values);
    const extended = processEnv();
    expect(extended[AUTH]).toBe('made-up-chart-token-suffix');
    expect(Object.keys(extended).filter(key => key.startsWith('NLP_MS_FALLBACK_'))).toEqual([]);
  }, TIMEOUT_MS);
});
