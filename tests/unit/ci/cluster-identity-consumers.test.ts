/**
 * Unit Test: the consumers of the cluster identity read it from cluster-identity.sh, which alone holds its literals
 * (GitHub #615, OpenSpec change make-test-cluster-identity-one-setting, design D1)
 *
 * The identity (cluster name, kubeconfig file name, the five host ports) used to be a literal in each of the runner, the
 * teardown script, the local server script and the vitest config. That is what stopped two runs from sharing a
 * machine. This file keeps it in one place:
 *  - a guard: none of those four files holds an identity literal in code (comments may cite the default, and the runner keeps the
 *    in-cluster Jaeger ports, which are not host ports); only cluster-identity.sh does;
 *  - the vitest config reads NLP_MS_TEST_KUBECONFIG and keeps the old default, so it no longer shadows the setting;
 *  - the reset script that was a fifth consumer is retired (GitHub #653), and nothing may point to it again.
 * (start-local-server.sh is covered in integration-server-script.test.ts, next to its other settings.)
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { LIBRARY_PATH, REPO_ROOT } from './_helpers/cluster-identity-harness';

/** The four files that used to hold the identity as literals. */
const CONSUMERS = [
  'tests/integration/infrastructure/run-integration-tests.sh',
  'tests/integration/infrastructure/teardown-cluster.sh',
  'tests/integration/infrastructure/start-local-server.sh',
  'vitest.integration.config.ts',
];

const IDENTITY_LITERALS: Array<[string, RegExp]> = [
  ['the default cluster name', /nlp-ms-test/],
  ['the kubeconfig file name', /kubeconfig-test\.yaml/],
  ['the default ingress port', /\b8180\b/],
  ['the default HTTPS port', /\b8443\b/],
  ['the default API port', /\b3100\b/],
  ['the default Jaeger port', /\b16686\b/],
  ['the default OTLP port', /\b4318\b/],
];

/**
 * Lines that may keep a literal, per file, and why. The Jaeger and OTLP ports the runner still names are the ones of the Jaeger
 * pod and Service inside the cluster, not host ports. A TypeScript file cannot source the library, so the vitest config carries
 * the old kubeconfig path as the fallback of NLP_MS_TEST_KUBECONFIG, on the line that reads the setting.
 */
const ALLOWED_LINES: Record<string, RegExp[]> = {
  'tests/integration/infrastructure/run-integration-tests.sh': [/^\s*(-\s+)?(containerPort|port|targetPort):\s*(16686|4318)\s*$/, /jaeger\.nlp-ms\.svc\.cluster\.local:4318\//],
  'vitest.integration.config.ts': [/NLP_MS_TEST_KUBECONFIG/],
};

const COMMENT_ONLY = /^\s*(#|\/\/|\/\*|\*)/;

/** The identity literals held by the code lines of `text`: a comment-only line and an allowed line do not count. */
function literalsInCode(text: string, allowed: RegExp[] = []): string[] {
  return text.split('\n').flatMap((line, i) => {
    if (COMMENT_ONLY.test(line) || allowed.some((pattern) => pattern.test(line))) return [];
    return IDENTITY_LITERALS.filter(([, pattern]) => pattern.test(line)).map(([what]) => `line ${i + 1}: ${what}: ${line.trim().slice(0, 100)}`);
  });
}

describe('the identity literals are held by cluster-identity.sh only', () => {
  test.each(CONSUMERS)('%s holds none in code', (file) => {
    expect(literalsInCode(fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8'), ALLOWED_LINES[file])).toEqual([]);
  });

  test('the allowed lines are all still there, so an exception cannot outlive the line it was made for', () => {
    for (const [file, patterns] of Object.entries(ALLOWED_LINES)) {
      const lines = fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8').split('\n');
      for (const pattern of patterns) expect(lines.some((line) => pattern.test(line)), `${file} has no line matching ${pattern}`).toBe(true);
    }
  });

  test('the guard sees a literal in code, and ignores one in a comment', () => {
    expect(literalsInCode('kind delete cluster --name nlp-ms-test')).toHaveLength(1);
    expect(literalsInCode('export KUBECONFIG=./kubeconfig-test.yaml')).toHaveLength(1);
    expect(literalsInCode('MCP_URL=http://nlp-ms.127.0.0.1.nip.io:8180')).toHaveLength(1);
    expect(literalsInCode('# the default is nlp-ms-test on 8180')).toEqual([]);
    expect(literalsInCode('  // kubeconfig-test.yaml')).toEqual([]);
  });

  test('the library holds every one of them, so the guard is not checking for things that are nowhere', () => {
    const library = fs.readFileSync(LIBRARY_PATH, 'utf-8');
    for (const [what, pattern] of IDENTITY_LITERALS) expect(library, what).toMatch(pattern);
    expect(library).toContain('nlp-ms.127.0.0.1.nip.io');
  });

  test.each(CONSUMERS.filter((file) => file.endsWith('.sh')))('%s sources the library', (file) => {
    expect(fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8')).toMatch(/^\s*(source|\.)\s+\S*cluster-identity\.sh/m);
  });
});

// The script that reset the resource-sync and capability-scan state of the test cluster was retired (GitHub #653): the two custom resources and the
// API route it used are gone from src/ and charts/. Its stem is written in parts so that a search for the name finds history only, as the issue asks.
const RETIRED_STEM = ['reset', 'sync', 'and', 'scan'].join('-');
const RETIRED_SCRIPT = `scripts/${RETIRED_STEM}-test-cluster.sh`;

describe('the retired reset script (GitHub #653)', () => {
  test('is gone, so nothing can source or run it', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, RETIRED_SCRIPT))).toBe(false);
  });

  // The library's header lists who sources it, the harness held the script's path, the guide described it, and the spec in force listed it among the
  // consumers that must read the identity (review CR-001): none may name it still.
  test.each([
    'tests/integration/infrastructure/cluster-identity.sh',
    'tests/unit/ci/_helpers/cluster-identity-harness.ts',
    'docs/dev/integration-testing-guide.md',
    'openspec/specs/integration-test-cluster-identity/spec.md',
  ])('%s does not point to it', (file) => {
    const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8');
    expect(text).not.toContain(RETIRED_STEM);
    expect(text).not.toMatch(/reset script/i);
  });
});

describe('vitest.integration.config.ts', () => {
  const saved = process.env.NLP_MS_TEST_KUBECONFIG;
  afterEach(() => {
    if (saved === undefined) delete process.env.NLP_MS_TEST_KUBECONFIG;
    else process.env.NLP_MS_TEST_KUBECONFIG = saved;
  });

  /** The KUBECONFIG the config hands the test workers, with NLP_MS_TEST_KUBECONFIG set to `value` (or not set). */
  async function workerKubeconfig(value?: string): Promise<unknown> {
    vi.resetModules();
    if (value === undefined) delete process.env.NLP_MS_TEST_KUBECONFIG;
    else process.env.NLP_MS_TEST_KUBECONFIG = value;
    const config = (await import('../../../vitest.integration.config')).default;
    return config.test?.env?.KUBECONFIG;
  }

  test.each([
    ['is not set: the old default', undefined, './kubeconfig-test.yaml'],
    ['is empty: the old default', '', './kubeconfig-test.yaml'],
    ['names another cluster\'s kubeconfig: that path', './tmp/nlp-ms-584/kubeconfig-test.yaml', './tmp/nlp-ms-584/kubeconfig-test.yaml'],
  ])('when NLP_MS_TEST_KUBECONFIG %s', async (_label, value, expected) => {
    expect(await workerKubeconfig(value)).toBe(expected);
  });
});
