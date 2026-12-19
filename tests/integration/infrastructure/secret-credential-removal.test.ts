/**
 * What `helm upgrade` and `helm rollback` do to the keys of the chart-owned Secret, on a real API server (GitHub #641).
 *
 * The chart used to write the Secret with `stringData`, and a credential taken out of the values stayed in the cluster. It
 * writes `data` now. Each test installs a release of its own, in a namespace of its own, with `replicaCount: 0` (only the
 * Secret is under test, so no image is needed) and removes both afterwards. The release from before the change is this
 * checkout's chart with the old Secret template (tests/integration/fixtures/chart-secret-before-641) put back.
 *
 * The keys are compared with `toEqual`, not `toMatchObject`: a key that stayed behind must fail the test.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const KUBECONFIG = process.env.KUBECONFIG as string;
const CHART = './charts';
const RUN = `${process.pid}-${Date.now().toString(36)}`;
const LEGACY_CHART = `./tmp/chart-before-641-${RUN}`;
const TIMEOUT_MS = 120_000;

const VALUES = {
  replicaCount: 0,
  postgres: { enabled: false },
  cache: { enabled: false, external: { url: 'redis://127.0.0.1:6379' } },
  qdrant: { enabled: false, external: { url: 'http://127.0.0.1:6333' } },
  knowledgeReconcile: { enabled: false },
  plugins: { 'agentic-tools': { enabled: false } },
};

/** The credentials of these tests, made up: the `secrets.*` values that supply them and the keys the chart stores them under. */
const AI = { aiProviderKey: 'made-up-ai-key' };
const AUTH = { auth: { token: 'made-up-auth-token' } };
const DISPATCH = { dispatchToken: { token: 'made-up-dispatch-secret' } };
const AI_DATA = { 'ai-provider-key': 'made-up-ai-key' };
const AUTH_DATA = { 'auth-token': 'made-up-auth-token' };
const DISPATCH_DATA = { 'dispatch-token-secret': 'made-up-dispatch-secret' };
// The two plugin tokens (GitHub #619), in the hex form the guide tells an operator to generate. Hex is also valid base64, so a
// token written unencoded under `data` would be accepted by the API server and stored as other bytes.
const PLUGIN_SERVER = 'a1b2c3d4'.repeat(8);
const PLUGIN_WORKER = 'f9e8d7c6'.repeat(8);
const PLUGIN = { pluginServerToken: { token: PLUGIN_SERVER }, pluginWorkerToken: { token: PLUGIN_WORKER } };
const PLUGIN_DATA = { 'plugin-server-token': PLUGIN_SERVER, 'plugin-worker-token': PLUGIN_WORKER };

function sh(command: string, args: string[], input?: string): string {
  return execFileSync(command, [`--kubeconfig=${KUBECONFIG}`, ...args], { encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: TIMEOUT_MS });
}

/** One release in one namespace of its own, named after the scenario and this run. */
function release(scenario: string) {
  const name = `sr-${scenario}-${RUN}`;
  const inNamespace = ['--namespace', name];
  const kubectl = (args: string[]) => sh('kubectl', [...inNamespace, ...args]);
  return {
    /** `helm upgrade --install` of this chart with these `secrets.*` values, on stdin and never in an argument. */
    apply(chart: string, secrets: Record<string, unknown>): void {
      sh('helm', [...inNamespace, 'upgrade', '--install', name, chart, '--create-namespace', '-f', '-'], yaml.dump({ ...VALUES, secrets }));
    },
    /** `helm upgrade` that passes no value, with no values file or one that holds none: Helm then reuses the values of the release. */
    upgradeWithoutValues(chart: string, emptyValuesFile?: string): void {
      sh('helm', [...inNamespace, 'upgrade', name, chart, ...(emptyValuesFile === undefined ? [] : ['-f', '-'])], emptyValuesFile);
    },
    rollback(revision: number): void {
      sh('helm', [...inNamespace, 'rollback', name, String(revision)]);
    },
    /** The keys and values of the live Secret. */
    data(): Record<string, string> {
      const secret = JSON.parse(kubectl(['get', 'secret', 'nlp-ms-secrets', '-o', 'json'])) as { data?: Record<string, string> };
      return Object.fromEntries(Object.entries(secret.data ?? {}).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf-8')]));
    },
    exists(): boolean {
      return kubectl(['get', 'secret', 'nlp-ms-secrets', '--ignore-not-found', '-o', 'name']).trim() !== '';
    },
    /** A key the chart never rendered, added by hand. */
    addByHand(key: string, value: string): void {
      kubectl(['patch', 'secret', 'nlp-ms-secrets', '--type=merge', '-p', JSON.stringify({ stringData: { [key]: value } })]);
    },
    /** The command the upgrade note gives an operator for a key that stayed behind. */
    removeByHand(key: string): void {
      kubectl(['patch', 'secret', 'nlp-ms-secrets', '--type=json', '-p', JSON.stringify([{ op: 'remove', path: `/data/${key}` }])]);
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

describe.concurrent('chart-owned Secret across helm upgrade and rollback (#641)', () => {
  beforeAll(() => {
    fs.cpSync(CHART, LEGACY_CHART, { recursive: true });
    fs.copyFileSync('tests/integration/fixtures/chart-secret-before-641/secret.yaml', path.join(LEGACY_CHART, 'templates/secret.yaml'));
  });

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
    fs.rmSync(LEGACY_CHART, { recursive: true, force: true });
    if (failures.length > 0) throw new Error(`Could not remove every test release:\n${failures.join('\n')}`);
  });

  test('an upgrade removes the key of a credential taken out of the values, and keeps a key added by hand', () => {
    const secret = ownRelease('remove');
    secret.apply(CHART, { ...AI, ...AUTH, ...DISPATCH });
    secret.addByHand('added-by-hand', 'kept');

    // No value passed: the release keeps its values, so every key stays.
    secret.upgradeWithoutValues(CHART);
    secret.upgradeWithoutValues(CHART, '{}');
    expect(secret.data()).toEqual({ ...AI_DATA, ...AUTH_DATA, ...DISPATCH_DATA, 'added-by-hand': 'kept' });

    secret.apply(CHART, AI);

    expect(secret.data()).toEqual({ ...AI_DATA, 'added-by-hand': 'kept' });
  }, TIMEOUT_MS);

  test('a rollback to a revision without a key removes it', () => {
    const secret = ownRelease('rollback');
    secret.apply(CHART, AI);
    secret.apply(CHART, { ...AI, ...DISPATCH });

    secret.rollback(1);

    expect(secret.data()).toEqual(AI_DATA);
  }, TIMEOUT_MS);

  test('the first upgrade from a stringData release removes no key while a credential is supplied; kubectl does, and later removals apply', () => {
    const secret = ownRelease('first');
    secret.apply(LEGACY_CHART, { ...AI, ...AUTH, ...DISPATCH });
    secret.apply(LEGACY_CHART, { ...AI, ...AUTH });
    // The defect of #641, on the old template: the dispatch secret is out of the values and still in the cluster.
    expect(secret.data()).toEqual({ ...AI_DATA, ...AUTH_DATA, ...DISPATCH_DATA });

    // The first upgrade to the new template also takes the auth token out. Helm compares it with a stringData manifest, so
    // neither key is removed, not by this upgrade and not by the next one.
    secret.apply(CHART, AI);
    secret.apply(CHART, AI);
    expect(secret.data()).toEqual({ ...AI_DATA, ...AUTH_DATA, ...DISPATCH_DATA });

    secret.removeByHand('auth-token');
    secret.removeByHand('dispatch-token-secret');
    expect(secret.data()).toEqual(AI_DATA);

    secret.apply(CHART, { ...AI, ...AUTH });
    secret.apply(CHART, AI);
    expect(secret.data()).toEqual(AI_DATA);
  }, TIMEOUT_MS);

  test('an upgrade that leaves no credential deletes the whole Secret, on the first upgrade too', () => {
    const secret = ownRelease('none');
    secret.apply(LEGACY_CHART, AUTH);
    secret.addByHand('added-by-hand', 'lost');

    secret.apply(CHART, {});

    expect(secret.exists()).toBe(false);
  }, TIMEOUT_MS);

  test('the plugin tokens are stored as supplied, and a rollback to the previous chart removes them', () => {
    const secret = ownRelease('plugin');
    secret.apply(LEGACY_CHART, AI);
    secret.apply(CHART, { ...AI, ...PLUGIN });
    expect(secret.data()).toEqual({ ...AI_DATA, ...PLUGIN_DATA });

    secret.rollback(1);

    expect(secret.data()).toEqual(AI_DATA);
  }, TIMEOUT_MS);

  test('a rollback to a stringData revision leaves only the keys that revision renders, a hand-added one included', () => {
    const secret = ownRelease('back');
    secret.apply(LEGACY_CHART, { ...AI, ...AUTH });
    secret.apply(CHART, AI);
    secret.addByHand('added-by-hand', 'lost');

    secret.rollback(1);

    expect(secret.data()).toEqual({ ...AI_DATA, ...AUTH_DATA });
  }, TIMEOUT_MS);
});
