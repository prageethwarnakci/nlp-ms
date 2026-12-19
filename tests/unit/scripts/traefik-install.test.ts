/**
 * Unit Test: the repository's Kind clusters get Traefik, pinned, from one script (GitHub #608, OpenSpec change
 * replace-ingress-nginx)
 *
 * ingress-nginx is retired. The integration runner, `./nlp.nu apply ingress nginx --provider kind` (which `./nlp.nu setup` runs)
 * and the Qdrant test-image workflow all run scripts/install-traefik.sh, so they cannot differ in chart version or settings.
 * A cluster that already runs ingress-nginx is refused and left as it is: both controllers would want port 80 of the node.
 *
 * The real script and the real scripts/ingress.nu run with stub `kubectl` and `helm` first on PATH; no cluster is touched.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse, parseAllDocuments } from 'yaml';
import { createSuiteDir, readStubCalls, RECORDING_STUB, removeSuiteDir, writeExecutable } from '../ci/_helpers/bash-function';
import { nuSuite } from './_helpers/nu-suite';

const REPO_ROOT = path.join(__dirname, '../../..');
const INSTALLER = path.join(REPO_ROOT, 'scripts/install-traefik.sh');
const VALUES = path.join(REPO_ROOT, 'scripts/traefik-values.yaml');
const INGRESS_CLASS = path.join(REPO_ROOT, 'scripts/traefik-ingressclass.yaml');
const CHART_VERSION = '43.3.1';
const REMOVAL_COMMAND =
  'kubectl delete --ignore-not-found -f https://raw.githubusercontent.com/kubernetes/ingress-nginx/controller-v1.15.1/deploy/static/provider/kind/deploy.yaml';
const CONTROLLER = 'Deployment ingress-nginx/ingress-nginx-controller';

/** `kubectl` that answers the controller query with $STUB_CONTROLLERS, or fails it with $STUB_GET_STATUS. */
const KUBECTL = RECORDING_STUB.replace(
  /exit 0\n$/,
  'if [ "$1" = get ]; then [ -n "${STUB_CONTROLLERS-}" ] && printf \'%s\\n\' "$STUB_CONTROLLERS"; exit "${STUB_GET_STATUS:-0}"; fi\nexit 0\n'
);
const HELM = RECORDING_STUB.replace(/exit 0\n$/, 'exit "${STUB_HELM_STATUS:-0}"\n');

const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8');
const tools = (calls: string[][]) => calls.map((call) => `${call[0]} ${call[1]}`);

describe('scripts/install-traefik.sh', () => {
  const baseDir = path.join(REPO_ROOT, 'tmp', 'traefik-install-tests'); // tmp/ is git-ignored
  let suiteDir = '';

  beforeAll(() => {
    suiteDir = createSuiteDir(baseDir);
    writeExecutable(path.join(suiteDir, 'kubectl'), KUBECTL);
    writeExecutable(path.join(suiteDir, 'helm'), HELM);
  });
  afterAll(() => removeSuiteDir(suiteDir, baseDir));

  function install(name: string, env: Record<string, string> = {}) {
    const callsFile = path.join(suiteDir, `${name}.calls`);
    const run = spawnSync('bash', ['--norc', INSTALLER], {
      cwd: suiteDir, // not the repository root: the script finds its files next to itself
      env: { PATH: `${suiteDir}:/usr/bin:/bin`, HOME: suiteDir, STUB_CALLS: callsFile, ...env },
      encoding: 'utf-8',
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}`, calls: readStubCalls(callsFile) };
  }

  test('installs the pinned chart with the values file, then applies the IngressClass', () => {
    const run = install('clean');

    expect(run.status, run.output).toBe(0);
    expect(tools(run.calls)).toEqual(['kubectl get', 'helm upgrade', 'kubectl apply']);
    expect(run.calls[1]).toEqual([
      'helm', 'upgrade', '--install', 'traefik', 'traefik',
      '--repo', 'https://traefik.github.io/charts',
      '--version', CHART_VERSION,
      '--namespace', 'traefik', '--create-namespace',
      '--skip-crds',
      '--values', VALUES,
      '--wait', '--timeout=300s',
    ]);
    expect(run.calls[2]).toEqual(['kubectl', 'apply', '-f', INGRESS_CLASS]);
    expect(run.output).toContain('Traefik serves the nginx ingress class');
  });

  test('looks for an ingress-nginx controller in every namespace, by its labels', () => {
    const [query] = install('query').calls;

    expect(query.slice(0, 6)).toEqual(['kubectl', 'get', 'deployments,daemonsets', '--all-namespaces', '-l', 'app.kubernetes.io/name=ingress-nginx,app.kubernetes.io/component=controller']);
  });

  test('refuses a cluster that runs ingress-nginx: names it, prints the removal command and changes nothing', () => {
    const run = install('ingress-nginx', { STUB_CONTROLLERS: CONTROLLER });

    expect(run.status, run.output).toBe(1);
    expect(tools(run.calls)).toEqual(['kubectl get']);
    expect(run.output).toContain(CONTROLLER);
    expect(run.output).toContain(REMOVAL_COMMAND);
  });

  test('stops when the cluster cannot be asked, before it installs anything', () => {
    const run = install('unreachable', { STUB_GET_STATUS: '1' });

    expect(run.status, run.output).not.toBe(0);
    expect(tools(run.calls)).toEqual(['kubectl get']);
  });

  test('a failed Helm install fails the script, and no IngressClass is applied', () => {
    const run = install('helm-fails', { STUB_HELM_STATUS: '1' });

    expect(run.status, run.output).not.toBe(0);
    expect(tools(run.calls)).toEqual(['kubectl get', 'helm upgrade']);
  });
});

describe('the settings of the installed controller (design Decision 2)', () => {
  const values = () => parse(fs.readFileSync(VALUES, 'utf-8'));
  const entryPoint = (hostPort: number) => ({ hostPort, transport: { respondingTimeouts: { readTimeout: 3600 } } });

  // Traefik waits 60 s for a connection and tries 3 times, so a request that meets a pod just replaced hangs for 180 s.
  test('one provider reads the Ingresses: the ingress-nginx one, with ingress-nginx\'s own 5 s connect timeout', () => {
    expect(values().providers).toEqual({
      kubernetesIngressNGINX: { enabled: true, proxyConnectTimeout: 5 },
      kubernetesIngress: { enabled: false },
      kubernetesCRD: { enabled: false },
    });
    // The chart's own IngressClass would be a default class that no provider serves.
    expect(values().ingressClass).toEqual({ enabled: false });
  });

  test('takes ports 80 and 443 of the node, waits an hour for a request, and replaces its pod in place', () => {
    expect(values()).toMatchObject({
      ports: { web: entryPoint(80), websecure: entryPoint(443) },
      service: { spec: { type: 'ClusterIP' } },
      updateStrategy: { type: 'Recreate', rollingUpdate: null },
      resources: { requests: { cpu: '100m', memory: '90Mi' } },
      global: { checkNewVersion: false },
    });
  });

  // Traefik applies configuration changes at most every 2 s by default, so after a rollout it can hold only the old pod.
  test('applies endpoint changes within 100 ms, not every 2 s', () => {
    expect(values().additionalArguments).toEqual(['--providers.providersthrottleduration=100ms']);
  });

  test('pulls the image from the publisher\'s ghcr.io repository, not from Docker Hub', () => {
    expect(values().image).toEqual({ registry: 'ghcr.io', repository: 'traefik/traefik' });
  });

  test('the IngressClass nginx names the controller value the chart\'s class has always had', () => {
    const [ingressClass] = parseAllDocuments(fs.readFileSync(INGRESS_CLASS, 'utf-8')).map((document) => document.toJS());

    expect(ingressClass).toEqual({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'IngressClass',
      metadata: { name: 'nginx' },
      spec: { controller: 'k8s.io/ingress-nginx' },
    });
  });
});

describe('who installs the controller', () => {
  test.each([
    'tests/integration/infrastructure/run-integration-tests.sh',
    '.github/workflows/build-qdrant-test-image.yml',
    'scripts/ingress.nu',
  ])('%s runs the shared installer', (file) => {
    expect(read(file)).toMatch(/^\s*(?:run: |\^bash )?(?:\.\/)?scripts\/install-traefik\.sh/m);
  });

  const installsIngressNginx = () => [
    'nlp.nu',
    'tests/integration/infrastructure/run-integration-tests.sh',
    ...fs.readdirSync(path.join(REPO_ROOT, 'scripts')).filter((name) => /\.(sh|nu)$/.test(name)).map((name) => `scripts/${name}`),
    ...fs.readdirSync(path.join(REPO_ROOT, '.github/workflows')).map((name) => `.github/workflows/${name}`),
  ];

  test('nothing in the repository\'s scripts and workflows installs ingress-nginx', () => {
    const files = installsIngressNginx();
    // A kubectl apply/create of its manifest (on one line or continued), or a Helm install of its chart.
    const install = /kubectl\s+(?:apply|create)[^\n]*(?:\\\n[^\n]*|\n\s+--filename[^\n]*)*kubernetes\/ingress-nginx|helm\s+(?:upgrade|install)[^\n]*(?:\\\n[^\n]*)*ingress-nginx/;

    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((file) => install.test(read(file)))).toEqual([]);
  });
});

const suite = nuSuite('traefik-install-nu', { kubectl: KUBECTL, helm: HELM });

/** `./nlp.nu apply ingress nginx --provider kind`, with the sourced script and the installer's files in the project. */
const APPLY_INGRESS = {
  scripts: ['ingress.nu', 'install-traefik.sh', 'traefik-values.yaml', 'traefik-ingressclass.yaml'],
  entryName: 'nlp.nu',
  entry: 'source scripts/ingress.nu\n\ndef main [] {}\n',
  nuArgs: ['apply', 'ingress', 'nginx', '--provider', 'kind'],
};

describe.skipIf(!suite.nu)('./nlp.nu apply ingress nginx', () => {
  test('on Kind it installs Traefik, says so and records the ingress address', () => {
    const run = suite.run('kind', APPLY_INGRESS);

    expect(run.status, run.output).toBe(0);
    expect(tools(run.calls)).toEqual(['kubectl get', 'helm upgrade', 'kubectl apply']);
    expect(run.output).toContain('Traefik serves the nginx ingress class');
    expect(suite.file('kind', '.env')?.content).toContain('export INGRESS_HOST=127.0.0.1.nip.io');
  });

  test('on a Kind cluster that runs ingress-nginx it fails, names it and changes nothing', () => {
    const run = suite.run('refused', APPLY_INGRESS, { STUB_CONTROLLERS: CONTROLLER });

    expect(run.status, run.output).not.toBe(0);
    expect(tools(run.calls)).toEqual(['kubectl get']);
    expect(run.output).toContain(CONTROLLER);
    expect(suite.file('refused', '.env')).toBeUndefined();
  });
});
