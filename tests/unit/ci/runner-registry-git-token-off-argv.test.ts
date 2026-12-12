/**
 * Unit Test: the integration runner's GHCR_TOKEN and NLP_MS_GIT_TOKEN never reach kubectl's or helm's argv (GitHub issue #521).
 *
 * tests/integration/infrastructure/run-integration-tests.sh used to pass the GHCR_TOKEN as `kubectl create secret
 * docker-registry --docker-password=...` and the NLP_MS_GIT_TOKEN inside `helm --set-json "extraEnv=[...]"`, readable with
 * `ps` or /proc/<pid>/cmdline by other users of a CI runner or dev host while the tool ran (#499 and #517 did the same for
 * the nlp-ms-secrets Secret). It now creates ghcr-pull-secret as a `kubernetes.io/dockerconfigjson` Secret from a
 * `--from-file` process substitution, and gives helm the extraEnv in a values file of mode 0600 that it removes afterwards.
 * This file runs the runner's own functions in bash with kubectl and helm stubs first on PATH, which record every argument
 * and the content of every file handed over, and pins: no argument holds a token (nor its base64), the Secret and the values
 * are what the old arguments gave, the values file is private and gone after the run (also when helm fails or the run stops).
 * Every value here is a made-up fixture.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { RECORDING_STUB, createSuiteDir, extractBashFunction, readStubCalls, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = 'tests/integration/infrastructure/run-integration-tests.sh';
const RUNNER = fs.readFileSync(path.join(REPO_ROOT, RUNNER_PATH), 'utf-8');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'runner-registry-git-token-off-argv');

const FUNCTIONS = [
  'json_escape',
  'print_ghcr_dockerconfigjson',
  'apply_ghcr_pull_secret',
  'print_nlp_ms_extra_env_values',
  'write_nlp_ms_helm_values',
  'helm_install_nlp_ms',
];

/**
 * A RECORDING_STUB that also appends the content of each file it is handed to $STUB_FILES, as `<tool>: <content>`: the file
 * of `--from-file=<key>=<path>` (kubectl) or of `-f <path>` (helm), the latter with `mode600` when only its owner can read
 * it. It exits with $STUB_EXIT (0 by default).
 */
const FILE_READING_STUB = RECORDING_STUB.replace(
  '\n',
  `
trap 'exit \${STUB_EXIT:-0}' EXIT
prev=""
for a in "$@"; do
  file=""
  case "$a" in --from-file=*=*) file="\${a#--from-file=*=}" ;; esac
  [ "$prev" = -f ] && [ "$a" != - ] && file="$a"
  if [ -n "$file" ]; then
    mode=""; [ -n "$(find "$file" -maxdepth 0 -perm 600 2>/dev/null)" ] && mode=" mode600"
    printf '%s%s: %s\\n' "\${0##*/}" "$mode" "$(cat "$file")" >> "$STUB_FILES"
  fi
  prev="$a"
done
`
);

const GHCR_TOKEN = 'fake-ghcr-token-521-aaaa1111';
const GIT_TOKEN = 'fake-git-token-521-bbbb2222';
const BASE_ENV = { GHCR_TOKEN, NLP_MS_GIT_TOKEN: GIT_TOKEN, NLP_MS_USER_PROMPTS_REPO: 'https://example.test/user-prompts', otel_tracing_enabled_flag: 'true' };

/** Values that need a JSON escape; each must come back unchanged from the JSON the runner writes (a trailing newline included). */
const AWKWARD_TOKENS: Array<[string, string]> = [
  ['a quote and a backslash', 'fake"to\\ken-521'],
  ['a tab', 'fake\ttoken-521'],
  ['a newline', 'fake\ntoken-521'],
  ['a carriage return', 'fake\rtoken-521'],
  ['a trailing newline', 'fake-token-521\n'],
  ['a backspace, a form feed and U+0001', 'fake\b-\f-\x01-token-521'],
];

let suiteDir: string;
let stubDir: string;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  stubDir = path.join(suiteDir, 'bin');
  fs.mkdirSync(stubDir);
  for (const tool of ['kubectl', 'helm']) writeExecutable(path.join(stubDir, tool), FILE_READING_STUB);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

let runNumber = 0;

/** Run the runner's functions plus the shell lines `steps` in a fresh directory (the runner's cwd) with `env`; the tools' calls and files. */
function run(steps: string[], env: Record<string, string> = {}, stubEnv: Record<string, string> = {}) {
  const runDir = path.join(suiteDir, `run-${runNumber++}`);
  fs.mkdirSync(runDir);
  const script = [
    'log_error() { echo "[ERROR] $1"; }',
    ...FUNCTIONS.map(name => extractBashFunction(RUNNER, name, RUNNER_PATH)),
    'CORPORATE_CA_FLAGS=()',
    'EMBEDDINGS_HELM_FLAGS=()',
    ...steps,
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    cwd: runDir,
    encoding: 'utf-8',
    env: {
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      HOME: runDir,
      STUB_CALLS: path.join(runDir, 'calls'),
      STUB_FILES: path.join(runDir, 'files'),
      MCP_SERVERS_JSON: '{}',
      AI_PROVIDER: 'fake',
      DEPLOY_AI_MODEL: 'fake',
      postgres_enabled_flag: 'true',
      ...BASE_ENV,
      ...env,
      ...stubEnv,
    },
  });
  const read = (name: string) => (fs.existsSync(path.join(runDir, name)) ? fs.readFileSync(path.join(runDir, name), 'utf-8') : '');
  const tmpDir = path.join(runDir, 'tmp');
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: readStubCalls(path.join(runDir, 'calls')),
    files: read('files').split('\n').filter(Boolean),
    leftoverValuesFiles: fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter(name => name.startsWith('nlp-ms-helm-values.')) : [],
  };
}

/** A shell step that prints 0 when the values file still exists and 1 when it is gone: the EXIT trap alone must not be what removes it. */
const REPORT_VALUES_FILE = 'test -e "$NLP_MS_HELM_VALUES_FILE"; echo "values file present after helm: $?"';

const argvOf = (calls: string[][]) => calls.flatMap(call => call.slice(1));
const callsOf = (calls: string[][], tool: string) => calls.filter(([name]) => name === tool);

describe('run-integration-tests.sh: ghcr-pull-secret is created without the token in kubectl argv (GitHub issue #521)', () => {
  test('no kubectl argument holds the token or its base64, and the Secret is a dockerconfigjson Secret for ghcr.io', () => {
    const result = run(['apply_ghcr_pull_secret']);

    expect(result.status, result.output).toBe(0);
    const argv = argvOf(result.calls);
    const forbidden = [GHCR_TOKEN, Buffer.from(`prageethw:${GHCR_TOKEN}`).toString('base64')];
    for (const value of forbidden) for (const arg of argv) expect(arg).not.toContain(value);
    expect(argv.filter(arg => arg.startsWith('--docker-'))).toEqual([]);

    const create = callsOf(result.calls, 'kubectl').find(([, ...args]) => args[0] === 'create')!;
    expect(create.slice(1, 7)).toEqual(['create', 'secret', 'generic', 'ghcr-pull-secret', '--namespace', 'nlp-ms']);
    expect(create).toContain('--type=kubernetes.io/dockerconfigjson');
    expect(create.some(arg => arg.startsWith('--from-file=.dockerconfigjson='))).toBe(true);
    expect(callsOf(result.calls, 'kubectl').filter(([, ...args]) => args[0] === 'apply')).toHaveLength(1);
  });

  test('the docker config is what `kubectl create secret docker-registry` stored for ghcr.io and prageethw', () => {
    const result = run(['apply_ghcr_pull_secret']);

    const [file] = result.files;
    expect(file).toMatch(/^kubectl: /);
    expect(JSON.parse(file.slice('kubectl: '.length))).toEqual({
      auths: { 'ghcr.io': { username: 'prageethw', password: GHCR_TOKEN, auth: Buffer.from(`prageethw:${GHCR_TOKEN}`).toString('base64') } },
    });
  });

  test.each(AWKWARD_TOKENS)('a token with %s still gives valid JSON, with the token as the password and in auth', (_name, token) => {
    const result = run(['apply_ghcr_pull_secret'], { GHCR_TOKEN: token });

    expect(JSON.parse(result.files[0].slice('kubectl: '.length)).auths['ghcr.io']).toEqual({
      username: 'prageethw',
      password: token,
      auth: Buffer.from(`prageethw:${token}`).toString('base64'),
    });
  });
});

describe('run-integration-tests.sh: the nlp-ms release gets NLP_MS_GIT_TOKEN in a private values file, not in helm argv (GitHub issue #521)', () => {
  const extraEnvOf = (result: ReturnType<typeof run>) => {
    const file = result.files.find(line => line.startsWith('helm'));
    expect(file, 'helm was given no values file').toBeDefined();
    return JSON.parse(file!.slice(file!.indexOf(': ') + 2)).extraEnv as Array<{ name: string; value: string }>;
  };

  test('no helm argument holds the token, there is no --set-json extraEnv, and the chart is still installed with its values file', () => {
    const result = run(['helm_install_nlp_ms']);

    expect(result.status, result.output).toBe(0);
    const [install] = callsOf(result.calls, 'helm');
    expect(install.slice(1, 4)).toEqual(['upgrade', '--install', 'nlp-ms']);
    for (const arg of argvOf(result.calls)) expect(arg).not.toContain(GIT_TOKEN);
    expect(install.filter(arg => arg.startsWith('extraEnv='))).toEqual([]);
    const valuesFlag = install.indexOf('-f');
    expect(valuesFlag).toBeGreaterThan(0);
    expect(install[valuesFlag + 1]).toMatch(/^\.\/tmp\/nlp-ms-helm-values\./);
    expect(install).toContain('--set-json');
    expect(install.slice(-2)).toEqual(['--wait', '--timeout=420s']);
  });

  test('the values file is readable only by its owner, holds the token, and is removed after helm', () => {
    const result = run(['helm_install_nlp_ms', REPORT_VALUES_FILE]);

    expect(result.output).toContain('values file present after helm: 1');

    expect(result.files.some(line => line.startsWith('helm mode600: '))).toBe(true);
    expect(extraEnvOf(result)).toContainEqual({ name: 'NLP_MS_GIT_TOKEN', value: GIT_TOKEN });
    expect(result.leftoverValuesFiles).toEqual([]);
  });

  test('the extraEnv is the list the --set-json argument gave, with the shell values filled in', () => {
    const result = run(['helm_install_nlp_ms'], { NLP_MS_TELEMETRY: 'true', otel_tracing_enabled_flag: 'false' });

    expect(extraEnvOf(result).map(({ name, value }) => `${name}=${value}`)).toEqual([
      'QDRANT_CAPABILITIES_COLLECTION=capabilities-policies',
      'DEBUG_NLP_MS=true',
      'NLP_MS_TELEMETRY=true',
      'CI=true',
      'NLP_MS_USER_PROMPTS_REPO=https://example.test/user-prompts',
      'NLP_MS_USER_PROMPTS_PATH=user-prompts',
      'NLP_MS_USER_PROMPTS_CACHE_TTL=0',
      `NLP_MS_GIT_TOKEN=${GIT_TOKEN}`,
      'OTEL_TRACING_ENABLED=false',
      'OTEL_EXPORTER_TYPE=otlp',
      'OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger.nlp-ms.svc.cluster.local:4318/v1/traces',
      'OTEL_SERVICE_NAME=nlp-ms-mcp',
      'IC_MS_BASE_URL=http://stub-ic-ms.stub-services.svc.cluster.local:3000',
      'ID_MS_BASE_URL=http://stub-id-ms.stub-services.svc.cluster.local:3001',
      'KNOWLEDGE_INGESTION_JOB_TTL_SECONDS=10800',
    ]);
  });

  test('with no NLP_MS_GIT_TOKEN and no NLP_MS_TELEMETRY the values are empty and false, as the --set-json defaults were', () => {
    const entries = extraEnvOf(run(['helm_install_nlp_ms'], { NLP_MS_GIT_TOKEN: '', NLP_MS_TELEMETRY: '' }));

    expect(entries).toContainEqual({ name: 'NLP_MS_GIT_TOKEN', value: '' });
    expect(entries).toContainEqual({ name: 'NLP_MS_TELEMETRY', value: 'false' });
  });

  test.each(AWKWARD_TOKENS)('a token with %s still gives valid JSON with the token as the value', (_name, token) => {
    expect(extraEnvOf(run(['helm_install_nlp_ms'], { NLP_MS_GIT_TOKEN: token }))).toContainEqual({ name: 'NLP_MS_GIT_TOKEN', value: token });
  });

  test('helm failing: its exit status is returned and the values file is removed all the same', () => {
    const result = run(['helm_install_nlp_ms || echo "helm status $?"', REPORT_VALUES_FILE], {}, { STUB_EXIT: '7' });

    expect(result.output).toContain('helm status 7');
    expect(result.output).toContain('values file present after helm: 1');
    expect(result.leftoverValuesFiles).toEqual([]);
  });

  test('the run stopping after the file is written: the EXIT trap removes it', () => {
    const result = run(['write_nlp_ms_helm_values', 'test -s "$NLP_MS_HELM_VALUES_FILE"', 'exit 3']);

    expect(result.status).toBe(3);
    expect(result.leftoverValuesFiles).toEqual([]);
    expect(result.calls).toEqual([]);
  });
});

describe('run-integration-tests.sh: no argument of kubectl or helm holds either token any more (GitHub issue #521)', () => {
  test('the runner holds no --docker-password argument and no extraEnv --set-json, and no GIT_TOKEN in a helm --set', () => {
    const code = RUNNER.split('\n').filter(line => !line.trimStart().startsWith('#'));

    expect(code.filter(line => line.includes('--docker-password') || line.includes('"extraEnv='))).toEqual([]);
    expect(code.filter(line => /--set(-json|-string)?\b/.test(line) && line.includes('GIT_TOKEN'))).toEqual([]);
  });
});
