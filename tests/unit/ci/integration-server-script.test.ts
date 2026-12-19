/**
 * GitHub issue #349 item 1: `npm run test:integration:server` starts nlp-ms on the host against the integration test
 * cluster, and that server could not dispatch. Since #328 (PR #335) a dispatch with no IC_MS_BASE_URL / ID_MS_BASE_URL is
 * refused (BASE_URL_NOT_CONFIGURED); since #237 (PR #338) nothing dispatches without DISPATCH_TOKEN_SECRET. The script
 * set neither.
 *
 * The script is now tests/integration/infrastructure/start-local-server.sh. This file pins what it gives the server:
 *  - DISPATCH_TOKEN_SECRET from the caller's environment, and never a value written in the repository. Without it the
 *    script refuses to start, since such a server dispatches nothing;
 *  - IC_MS_BASE_URL and ID_MS_BASE_URL: the caller's, or the local stubs' default ports (3000 and 3001);
 *  - the test-cluster settings the npm script set before (port 3456, kubeconfig-test.yaml, Qdrant on 6335, ...);
 *  - bearer tokens and AI keys from the caller's environment, with a warning when IC_MS_BEARER_TOKEN is missing, since
 *    the IC-MS stub refuses a create without one;
 *  - the caller's choice of authentication (GitHub issue #806): NLP_MS_AUTH_TOKEN, or NLP_MS_AUTH_DISABLED=true. With
 *    neither the server would refuse every request, so the script refuses to start.
 * The script runs `node dist/mcp/server.js` from the directory it is started in, as npm does from the repository root.
 * Each test starts it in a scratch directory whose dist/mcp/server.js prints the environment it was given, so no
 * server, cluster or stub runs. Every secret here is a made-up fixture.
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { LINKED_OWN_KUBECONFIG_CASES, lay, type Layout } from './_helpers/cluster-identity-harness';

const REPO_ROOT = path.join(__dirname, '../../..');
const TMP_ROOT = path.join(REPO_ROOT, 'tmp');
const SCRIPT_PATH = 'tests/integration/infrastructure/start-local-server.sh';
const SCRIPT = path.join(REPO_ROOT, SCRIPT_PATH);

const SECRET = 'fake-dispatch-secret-349-aaaa1111';
const BEARER = 'fake-bearer-349-bbbb2222';
const AUTH_TOKEN = 'fake-auth-token-806-cccc3333';

/**
 * A dist/mcp/server.js that prints the environment it was started with, as JSON, and exits. It adds
 * SESSION_DIR_EXISTS: the real server exits at startup when NLP_MS_SESSION_DIR does not exist.
 */
const FAKE_SERVER =
  "const fs = require('fs');\n" +
  "process.stdout.write(JSON.stringify({ ...process.env, SESSION_DIR_EXISTS: String(fs.existsSync(process.env.NLP_MS_SESSION_DIR || '')) }));\n";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stderr: string;
  /** The environment the server was started with, or undefined when it was not started. */
  serverEnv?: Record<string, string>;
}

/**
 * Run the script in a scratch directory holding the fake server and `layout` (see `lay`), with only PATH, HOME, an auth
 * token and `env` set; `env` wins, so a case sets NLP_MS_AUTH_TOKEN to '' to run without one.
 */
function runScript(env: Record<string, string>, layout: Layout = {}): Run {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'start-local-server-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'dist/mcp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist/mcp/server.js'), FAKE_SERVER);
  lay(dir, layout);

  const result = spawnSync('bash', [SCRIPT], {
    cwd: dir,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH ?? '', HOME: dir, NLP_MS_AUTH_TOKEN: AUTH_TOKEN, ...env },
  });
  return {
    status: result.status,
    stderr: result.stderr,
    serverEnv: result.stdout ? (JSON.parse(result.stdout) as Record<string, string>) : undefined,
  };
}

describe('test:integration:server gives the server what a local dispatch needs (#349)', () => {
  test('with DISPATCH_TOKEN_SECRET set, the server gets it, the local stubs as IC-MS and ID-MS, and the test-cluster settings', () => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({
      DISPATCH_TOKEN_SECRET: SECRET,
      IC_MS_BASE_URL: 'http://localhost:3000',
      ID_MS_BASE_URL: 'http://localhost:3001',
      KUBECONFIG: './kubeconfig-test.yaml',
      PORT: '3456',
      NLP_MS_SESSION_DIR: './tmp/sessions',
      TRANSPORT_TYPE: 'http',
      QDRANT_URL: 'http://localhost:6335',
      QDRANT_CAPABILITIES_COLLECTION: 'capabilities-policies',
    });
    expect(run.stderr).toContain('IC-MS at http://localhost:3000');
    expect(run.stderr).toContain('ID-MS at http://localhost:3001');
  });

  test('it creates the session directory the server requires, so a fresh checkout starts', () => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ NLP_MS_SESSION_DIR: './tmp/sessions', SESSION_DIR_EXISTS: 'true' });
  });

  test('base URLs set in the environment are used instead of the local stubs', () => {
    const run = runScript({
      DISPATCH_TOKEN_SECRET: SECRET,
      IC_MS_BEARER_TOKEN: BEARER,
      IC_MS_BASE_URL: 'http://ic-ms.example.test:8080',
      ID_MS_BASE_URL: 'http://id-ms.example.test:8081',
    });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ IC_MS_BASE_URL: 'http://ic-ms.example.test:8080', ID_MS_BASE_URL: 'http://id-ms.example.test:8081' });
    expect(run.stderr).toContain('IC-MS at http://ic-ms.example.test:8080');
  });

  test('bearer tokens and AI keys in the environment reach the server, and no bearer warning is printed', () => {
    const run = runScript({
      DISPATCH_TOKEN_SECRET: SECRET,
      IC_MS_BEARER_TOKEN: BEARER,
      ID_MS_BEARER_TOKEN: `${BEARER}-id`,
      ANTHROPIC_API_KEY: 'fake-anthropic-349',
      OPENAI_API_KEY: 'fake-openai-349',
    });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({
      IC_MS_BEARER_TOKEN: BEARER,
      ID_MS_BEARER_TOKEN: `${BEARER}-id`,
      ANTHROPIC_API_KEY: 'fake-anthropic-349',
      OPENAI_API_KEY: 'fake-openai-349',
    });
    expect(run.stderr).not.toContain('IC_MS_BEARER_TOKEN');
  });
});

describe('test:integration:server port (#349 review CR-003)', () => {
  test('NLP_MS_LOCAL_PORT moves the server off 3456, so it can run beside another local server', () => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER, NLP_MS_LOCAL_PORT: '45678' });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ PORT: '45678' });
  });

  test('a PORT set in the environment is not used: the server stays on 3456', () => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER, PORT: '9999' });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ PORT: '3456' });
  });

  test.each(['abc', '0', '65536', '34 56'])('NLP_MS_LOCAL_PORT=%j is refused and no server starts', (port) => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER, NLP_MS_LOCAL_PORT: port });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('NLP_MS_LOCAL_PORT must be a port number from 1 to 65535');
    expect(run.serverEnv).toBeUndefined();
  });
});

describe('test:integration:server does not start a server that cannot dispatch (#349)', () => {
  test('without DISPATCH_TOKEN_SECRET it refuses to start, names the variable and starts no server', () => {
    const run = runScript({ IC_MS_BEARER_TOKEN: BEARER });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('DISPATCH_TOKEN_SECRET is not set');
    expect(run.serverEnv).toBeUndefined();
  });

  test('an empty DISPATCH_TOKEN_SECRET is refused the same way', () => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: '', IC_MS_BEARER_TOKEN: BEARER });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('DISPATCH_TOKEN_SECRET is not set');
    expect(run.serverEnv).toBeUndefined();
  });

  test('without IC_MS_BEARER_TOKEN it starts, but warns that the IC-MS stub refuses a create without one', () => {
    const run = runScript({ DISPATCH_TOKEN_SECRET: SECRET });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toBeDefined();
    expect(run.serverEnv).not.toHaveProperty('IC_MS_BEARER_TOKEN');
    expect(run.stderr).toContain('IC_MS_BEARER_TOKEN is not set');
  });
});

describe('test:integration:server does not start a server that refuses every request (#806)', () => {
  const required = { DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER };

  test('the auth token reaches the server, and the script does not switch authentication off', () => {
    const run = runScript(required);

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ NLP_MS_AUTH_TOKEN: AUTH_TOKEN });
    expect(run.serverEnv).not.toHaveProperty('NLP_MS_AUTH_DISABLED');
  });

  test('NLP_MS_AUTH_DISABLED=true starts it without a token', () => {
    const run = runScript({ ...required, NLP_MS_AUTH_TOKEN: '', NLP_MS_AUTH_DISABLED: 'true' });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ NLP_MS_AUTH_DISABLED: 'true' });
  });

  test.each([
    ['no token and no switch', {}],
    ['a switch that does not say exactly true', { NLP_MS_AUTH_DISABLED: 'yes' }],
  ])('%s: it refuses to start, names both variables and starts no server', (_name, env) => {
    const run = runScript({ ...required, NLP_MS_AUTH_TOKEN: '', ...env });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('NLP_MS_AUTH_TOKEN is not set');
    expect(run.stderr).toContain('NLP_MS_AUTH_DISABLED=true');
    expect(run.serverEnv).toBeUndefined();
  });
});

// GitHub #615: the kubeconfig the server gets is the one of the integration test cluster identity (cluster-identity.sh), so a
// local server can run against a cluster of another name. With no setting it is ./kubeconfig-test.yaml, pinned above.
describe('test:integration:server uses the cluster identity (#615)', () => {
  const required = { DISPATCH_TOKEN_SECRET: SECRET, IC_MS_BEARER_TOKEN: BEARER };

  test('another cluster name gives the server the kubeconfig of that cluster', () => {
    const run = runScript({ ...required, NLP_MS_TEST_CLUSTER: 'nlp-ms-584' });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml', PORT: '3456' });
  });

  test("a kubeconfig set in NLP_MS_TEST_KUBECONFIG inside the cluster's own directory is used as it is", () => {
    const kubeconfig = './tmp/nlp-ms-584/own/kubeconfig-test.yaml';
    const run = runScript({ ...required, NLP_MS_TEST_CLUSTER: 'nlp-ms-584', NLP_MS_TEST_KUBECONFIG: kubeconfig });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ KUBECONFIG: kubeconfig });
  });

  // The last is a kubeconfig of another cluster given to the default cluster, such as a variable left over in a shell would (review CR-003).
  test.each([
    ['NLP_MS_TEST_CLUSTER', 'My_Cluster'],
    ['NLP_MS_TEST_KUBECONFIG', './tmp/other/my-kubeconfig.yaml'],
    ['NLP_MS_TEST_KUBECONFIG', './tmp/nlp-ms-584/kubeconfig-test.yaml'],
  ])('%s=%s is refused, naming the setting, and no server starts', (setting, value) => {
    const run = runScript({ ...required, [setting]: value });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(setting);
    expect(run.serverEnv).toBeUndefined();
  });

  // The kubeconfig a cluster derives for itself is checked for links like one that is set (review CR-004): the server does not start on the file of
  // another cluster, whether the setting is not set or set to the derived path.
  test.each(LINKED_OWN_KUBECONFIG_CASES)('$what is refused, naming the setting, and no server starts', ({ layout, settings }) => {
    const run = runScript({ ...required, ...settings }, layout);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('NLP_MS_TEST_KUBECONFIG');
    expect(run.serverEnv).toBeUndefined();
  });

  test('a ./tmp that is a link to another place is as good as any other: the server starts on the derived kubeconfig', () => {
    const run = runScript({ ...required, NLP_MS_TEST_CLUSTER: 'nlp-ms-584' }, { 'elsewhere/': '', tmp: { link: 'elsewhere' } });

    expect(run.status).toBe(0);
    expect(run.serverEnv).toMatchObject({ KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml' });
  });
});

describe('test:integration:server wiring (#349)', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf-8')) as { scripts: Record<string, string> };
  /** Read per test, so a missing script fails only the tests that read it. */
  const scriptText = (): string => fs.readFileSync(SCRIPT, 'utf-8');

  test('the npm script runs start-local-server.sh', () => {
    expect(packageJson.scripts['test:integration:server']).toBe(`./${SCRIPT_PATH}`);
  });

  test('the script is executable, so npm can run it directly', () => {
    expect(fs.statSync(SCRIPT).mode & 0o111).not.toBe(0);
  });

  test('no DISPATCH_TOKEN_SECRET value is written in the npm script or the shell script', () => {
    expect(packageJson.scripts['test:integration:server']).not.toContain('DISPATCH_TOKEN_SECRET');
    // An assignment, as a statement: only messages and comments may show the variable being set.
    expect(scriptText()).not.toMatch(/^\s*(export\s+)?DISPATCH_TOKEN_SECRET=/m);
  });

  test('the default base URLs are the ports the local stubs listen on when no port is given', () => {
    const icMsStub = fs.readFileSync(path.join(REPO_ROOT, 'tests/integration/infrastructure/stub-ic-ms-server.js'), 'utf-8');
    const idMsStub = fs.readFileSync(path.join(REPO_ROOT, 'tests/integration/infrastructure/stub-id-ms-server.js'), 'utf-8');

    expect(icMsStub).toContain("process.env.PORT || '3000'");
    expect(idMsStub).toContain("process.env.ID_MS_SERVER_PORT || '3001'");
    expect(scriptText()).toContain('http://localhost:3000');
    expect(scriptText()).toContain('http://localhost:3001');
  });
});
