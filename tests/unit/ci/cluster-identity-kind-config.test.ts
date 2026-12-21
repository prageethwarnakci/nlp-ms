/**
 * Unit Test: the Kind configuration cluster-identity.sh renders for a run (GitHub #615, design D4)
 *
 * Each run writes ./tmp/<name>/kind-test.yaml from the committed tests/integration/infrastructure/kind-test.yaml, replacing
 * the `name:` line and the two `hostPort:` lines and nothing else, in pure bash (no envsubst, yq or sed -i). The committed file
 * stays the default and the only source: it is also read by path by .github/workflows/build-qdrant-test-image.yml. So:
 *  - with no setting the output equals the committed file byte for byte (1410 bytes, no final newline, sha256 below);
 *  - with settings it differs in exactly three lines, and the container ports and every other line are unchanged;
 *  - a copy of the file that lacks an expected line, or has one twice, is refused and nothing is written;
 *  - only the ingress ports 80 and 443 are mapped: a mapping with nothing behind it would still reserve its host port (GitHub #655);
 *  - a final newline in the source is kept, an absent one stays absent;
 *  - the file is not written through a symbolic link, at the file or at its directory, whatever it leads to (review CR-004): a link named
 *    kind-test.yaml in the directory of a cluster, to the kubeconfig of another cluster, would have that kubeconfig overwritten.
 *
 * Runs the REAL library in bash with the recording stubs first on PATH; no cluster is touched.
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  BASH,
  KIND_CONFIG_PATH,
  KIND_CONFIG_SHA256,
  LIBRARY_PATH,
  OTHER_CLUSTER_CONTENT,
  OTHER_CLUSTER_KUBECONFIG,
  Sandbox,
  bashC,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const COMMITTED = fs.readFileSync(KIND_CONFIG_PATH);
const COMMITTED_TEXT = COMMITTED.toString('utf-8');
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** The 1-based lines of kind-test.yaml that name the cluster and its two host ports. */
const CHANGEABLE_LINES = [3, 45, 48];
const OTHER_PORTS = {
  NLP_MS_TEST_INGRESS_PORT: '18180',
  NLP_MS_TEST_HTTPS_PORT: '18443',
};
/** The settings GitHub #655 removed with their mappings, each with a value that would show in the output if it were read. */
const REMOVED_SETTINGS = {
  NLP_MS_TEST_API_PORT: '13100',
  NLP_MS_TEST_JAEGER_PORT: '26686',
  NLP_MS_TEST_OTLP_PORT: '14318',
};

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('cluster-identity-kind-config-test');
});
afterAll(() => sandbox.dispose());

interface Rendered {
  status: number | null;
  stderr: string;
  run: Run;
  /** The bytes written to the destination, or undefined when nothing was written there. */
  output?: Buffer;
}

/**
 * Source the library with `settings` and render. `source` and `dest` are the function's optional arguments: a path relative
 * to the run's directory. Without a destination the library writes ./tmp/<name>/kind-test.yaml. `layout` (see `lay`) is laid out first.
 */
function render(settings: Record<string, string>, source?: Buffer | string, dest?: string, layout: Layout = {}): Rendered {
  const run = sandbox.newRun(settings);
  lay(run.cwd, layout);
  if (source !== undefined) fs.writeFileSync(path.join(run.cwd, 'fixture.yaml'), source);
  const args = [source === undefined ? '' : "'fixture.yaml'", dest ? `'${dest}'` : ''].join(' ');
  const script = `source '${LIBRARY_PATH}' || exit $?\ncluster_identity_render_kind_config ${args}`;
  const result = spawnSync(BASH, bashC(script), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  const written = path.join(run.cwd, dest ?? `tmp/${settings.NLP_MS_TEST_CLUSTER ?? 'nlp-ms-test'}/kind-test.yaml`);
  return { status: result.status, stderr: result.stderr, run, output: fs.existsSync(written) ? fs.readFileSync(written) : undefined };
}

/** The [containerPort, hostPort] pairs of a rendered file, in file order. */
function portPairs(text: string): number[][] {
  const lines = text.split('\n');
  return lines.flatMap((line, i) => {
    const container = /^\s*- containerPort: (\d+)$/.exec(line);
    const host = /^\s*hostPort: (\d+)$/.exec(lines[i + 1] ?? '');
    return container && host ? [[Number(container[1]), Number(host[1])]] : [];
  });
}

/** The 1-based numbers of the lines that differ between two texts of the same line count. */
function changedLines(before: string, after: string): number[] {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b).toHaveLength(a.length);
  return a.flatMap((line, i) => (line === b[i] ? [] : [i + 1]));
}

describe('the committed kind-test.yaml', () => {
  test('is the 49-line file with no final newline that the default rendering must equal', () => {
    expect(sha256(COMMITTED)).toBe(KIND_CONFIG_SHA256);
    expect(COMMITTED).toHaveLength(1410);
    expect(COMMITTED_TEXT.endsWith('\n')).toBe(false);
    expect(COMMITTED_TEXT.split('\n')).toHaveLength(49);
  });
});

describe('rendering with the settings of a run', () => {
  test('with no setting the output is the committed file, byte for byte, written under ./tmp/<name>/', () => {
    const r = render({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.output?.equals(COMMITTED)).toBe(true);
    expect(sha256(r.output ?? '')).toBe(KIND_CONFIG_SHA256);
    expect(r.run.tree()).toEqual(['tmp/', 'tmp/nlp-ms-test/', 'tmp/nlp-ms-test/kind-test.yaml']);
    expect(r.run.calls()).toEqual([]);
  });

  test('a name and two other ports change exactly the name line and the two host port lines', () => {
    const r = render({ NLP_MS_TEST_CLUSTER: 'nlp-ms-584', ...OTHER_PORTS });
    expect(r.status, r.stderr).toBe(0);
    const text = r.output?.toString('utf-8') ?? '';
    expect(changedLines(COMMITTED_TEXT, text)).toEqual(CHANGEABLE_LINES);
    const lines = text.split('\n');
    expect(CHANGEABLE_LINES.map((n) => lines[n - 1])).toEqual([
      'name: nlp-ms-584',
      '    hostPort: 18180',
      '    hostPort: 18443',
    ]);
    expect(portPairs(text).map(([container]) => container)).toEqual(portPairs(COMMITTED_TEXT).map(([container]) => container));
    expect(r.run.tree()).toEqual(['tmp/', 'tmp/nlp-ms-584/', 'tmp/nlp-ms-584/kind-test.yaml']);
  });

  test('the ingress and HTTPS ports are the host ports of the container ports 80 and 443, the only two mapped', () => {
    const r = render({ NLP_MS_TEST_INGRESS_PORT: '18180', NLP_MS_TEST_HTTPS_PORT: '18443' });
    expect(portPairs(r.output?.toString('utf-8') ?? '')).toEqual([[80, 18180], [443, 18443]]);
  });

  test('the container ports 3000, 16686 and 4318 are not mapped, and the three removed settings are not honoured', () => {
    const r = render(REMOVED_SETTINGS);
    expect(r.status, r.stderr).toBe(0);
    const text = r.output?.toString('utf-8') ?? '';
    expect(portPairs(text)).toEqual([[80, 8180], [443, 8443]]);
    expect(text).not.toMatch(/(containerPort|hostPort): (3000|3100|16686|4318|13100|26686|14318)\b/);
    expect(text).toBe(COMMITTED_TEXT);
  });

  test('a port that equals another setting default is replaced once, not twice', () => {
    // The HTTPS port takes 8180, the default of the ingress port, which itself moves to 18180: a replacement run in turns would clash.
    const r = render({ NLP_MS_TEST_HTTPS_PORT: '8180', NLP_MS_TEST_INGRESS_PORT: '18180' });
    expect(portPairs(r.output?.toString('utf-8') ?? '').slice(0, 2)).toEqual([[80, 18180], [443, 8180]]);
  });

  test('a destination argument is written to, in a directory the library creates', () => {
    const r = render({}, COMMITTED, 'out/deeper/kind.yaml');
    expect(r.status, r.stderr).toBe(0);
    expect(r.output?.equals(COMMITTED)).toBe(true);
  });
});

describe('a source that is not the committed file', () => {
  test.each(['\n', '\n\n'])('keeps a final newline it has (%j), and renders the same lines', (ending) => {
    const r = render({ NLP_MS_TEST_CLUSTER: 'nlp-ms-584' }, `${COMMITTED_TEXT}${ending}`, 'out.yaml');
    expect(r.status, r.stderr).toBe(0);
    const text = r.output?.toString('utf-8') ?? '';
    expect(text.endsWith(`TCP${ending}`)).toBe(true);
    expect(changedLines(`${COMMITTED_TEXT}${ending}`, text)).toEqual([3]);
  });

  test.each([
    ['lacks the name line', COMMITTED_TEXT.replace('name: nlp-ms-test\n', ''), 'name: nlp-ms-test'],
    ['has another default host port (8444 for 8443)', COMMITTED_TEXT.replace('hostPort: 8443', 'hostPort: 8444'), '    hostPort: 8443'],
    ['has the 8180 line twice, apart', `${COMMITTED_TEXT}\n    hostPort: 8180`, '    hostPort: 8180'],
    ['has the 8180 line twice, one after the other', COMMITTED_TEXT.replace('    hostPort: 8180\n', '    hostPort: 8180\n    hostPort: 8180\n'), '    hostPort: 8180'],
    ['has the name line twice', COMMITTED_TEXT.replace('nodes:', 'name: nlp-ms-test\nnodes:'), 'name: nlp-ms-test'],
    ['is empty', '', 'name: nlp-ms-test'],
  ])('a copy that %s is refused, naming the line, and nothing is written', (_label, source, line) => {
    const r = render({ NLP_MS_TEST_CLUSTER: 'nlp-ms-584' }, source, 'out/kind.yaml');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('expected exactly one line');
    expect(r.stderr).toContain(line);
    expect(r.output).toBeUndefined();
    expect(r.run.tree()).toEqual(['fixture.yaml']);
  });

  test('a source that does not exist is refused, and nothing is written', () => {
    const run = sandbox.newRun({});
    const script = `source '${LIBRARY_PATH}' || exit $?\ncluster_identity_render_kind_config 'missing.yaml' 'out.yaml'`;
    const result = spawnSync(BASH, bashC(script), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('missing.yaml');
    expect(run.tree()).toEqual([]);
  });
});

describe('a destination that is a symbolic link', () => {
  // The file is written with a redirect, which follows a link. A link named kind-test.yaml in the directory of nlp-ms-615 that leads to the
  // kubeconfig of nlp-ms-584 would have that kubeconfig overwritten with Kind configuration text, though the kubeconfig check lets the
  // cluster's own directory be: so the renderer refuses to write through a link, at the file or at its directory, even one that leads nowhere
  // (a write creates its target). Nothing is created, and the run stops before it deletes a cluster.
  const OTHER = { [OTHER_CLUSTER_KUBECONFIG]: OTHER_CLUSTER_CONTENT, 'tmp/nlp-ms-584/kind-test.yaml': 'the Kind config of the other cluster' };
  const LINKS: Array<[string, Record<string, string>, Layout]> = [
    ["the file a link to another cluster's kubeconfig", { NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }, { ...OTHER, 'tmp/nlp-ms-615/kind-test.yaml': { link: '../nlp-ms-584/kubeconfig-test.yaml' } }],
    ['the file a link that leads nowhere', { NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }, { ...OTHER, 'tmp/nlp-ms-615/kind-test.yaml': { link: '../nlp-ms-584/new.yaml' } }],
    ["the directory of the default cluster a link to another cluster's directory", {}, { ...OTHER, 'tmp/nlp-ms-test': { link: 'nlp-ms-584' } }],
  ];

  test.each(LINKS)('is refused, naming the link, with %s, and the file it leads to is untouched', (_what, settings, layout) => {
    const r = render(settings, undefined, undefined, layout);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('is a symbolic link');
    expect(r.stderr).toContain('kind-test.yaml');
    expect(fs.readFileSync(path.join(r.run.cwd, OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe(OTHER_CLUSTER_CONTENT);
    expect(fs.readFileSync(path.join(r.run.cwd, 'tmp/nlp-ms-584/kind-test.yaml'), 'utf-8')).toBe('the Kind config of the other cluster');
    expect(fs.existsSync(path.join(r.run.cwd, 'tmp/nlp-ms-584/new.yaml'))).toBe(false);
  });

  test('an earlier rendering that is a file of its own is written again, as every fresh run does', () => {
    const r = render({ NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }, undefined, undefined, { 'tmp/nlp-ms-615/kind-test.yaml': 'stale' });
    expect(r.status, r.stderr).toBe(0);
    expect(changedLines(COMMITTED_TEXT, r.output?.toString('utf-8') ?? '')).toEqual([3]);
  });

  test('./tmp itself a link to another place is no obstacle', () => {
    const r = render({ NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }, undefined, undefined, { 'elsewhere/': '', tmp: { link: 'elsewhere' } });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(r.run.cwd, 'elsewhere/nlp-ms-615/kind-test.yaml'), 'utf-8')).toContain('name: nlp-ms-615\n');
  });
});
