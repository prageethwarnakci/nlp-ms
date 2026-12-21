/**
 * Unit test: scripts/kubectl-guard-differential.js (GitHub issue #674).
 *
 * The script gives argument lists to the kubectl tool's guard and to the pinned kubectl, and fails when
 * the guard allows one that kubectl reads as `exec`, `port-forward`, `proxy` or `cp`. It needs the real
 * kubectl, so the run itself is a manual check. These tests cover its own logic with a fake or stub
 * kubectl: the vectors, the reading of kubectl's answers, the `proxy` rule, the pin and the exit codes.
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MIRROR_REPO } from '../ci/_helpers/workflow-conditions';

interface Flag {
  long: string;
  short?: string;
  takesValue: boolean;
}

interface RunOptions {
  kubectl: (argv: string[]) => Promise<string>;
  checkArgs: (argv: string[]) => unknown;
  lists?: { commands: string[]; before: Flag[]; after: Flag[]; logs: Flag[] };
  vectors?: string[][];
  pinned?: string;
  allowVersionMismatch?: boolean;
  log: (line: string) => void;
}

interface Script {
  buildVectors(): string[][];
  isSafeToRun(argv: string[]): boolean;
  classify(output: string): string;
  arityOf(output: string): string;
  pinnedVersion(dockerfile: string): string | undefined;
  clientVersion(output: string): string | undefined;
  run(options: RunOptions): Promise<number>;
}

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/kubectl-guard-differential.js');
const load = (): Script => createRequire(__filename)(SCRIPT) as Script;

const PROBE = '--unknown-probe';
const usage = (command: string) => `error: unknown flag: ${PROBE}\nSee 'kubectl ${command} --help' for usage.\n`;

/** A kubectl that reads the first word of `get`, `delete` and the four refused commands as the command. */
const fakeKubectl =
  (override: (argv: string[]) => string | undefined = () => undefined, version = 'v1.36.0') =>
  async (argv: string[]): Promise<string> => {
    if (argv[0] === 'version') return `Client Version: ${version}\nKustomize Version: v5.8.1\n`;
    const answer = override(argv);
    if (answer !== undefined) return answer;
    const word = argv.find((a) => ['get', 'delete', 'exec', 'port-forward', 'proxy', 'cp', 'logs'].includes(a));
    return usage(word ?? '');
  };

/** Runs the script's `run` with a guard that allows the lists that start with `get`. */
async function check(options: Partial<RunOptions> = {}): Promise<{ status: number; output: string }> {
  const lines: string[] = [];
  const status = await load().run({
    kubectl: fakeKubectl(),
    checkArgs: (argv) => (argv[0] === 'get' ? undefined : { error: 'refused' }),
    vectors: [['get', 'pods'], ['exec', 'pod']],
    pinned: 'v1.36.0',
    log: (line) => lines.push(line),
    ...options,
  });
  return { status, output: lines.join('\n') };
}

describe('the vectors', () => {
  const vectors = load().buildVectors();
  const keys = new Set(vectors.map((v) => JSON.stringify(v)));
  const safe = vectors.filter((v) => load().isSafeToRun([...v, PROBE]));

  test('holds no vector twice', () => {
    expect(keys.size).toBe(vectors.length);
  });

  test('holds the 8,114 vectors of Live check S3, and the same with delete', () => {
    expect(safe.filter((v) => !v.includes('delete'))).toHaveLength(8114);
    expect(safe).toHaveLength(13910);
  });

  test('holds the known bypass and the refused word as a namespace', () => {
    expect(keys).toContain(JSON.stringify(['--help', 'get', 'exec', '--help=false']));
    expect(keys).toContain(JSON.stringify(['-n', 'exec', 'get']));
  });

  test('leaves the probe to the run, so that the guard is asked about the call of a caller', () => {
    expect(vectors.filter((v) => v.includes(PROBE))).toEqual([]);
  });
});

describe('the reading of what kubectl printed', () => {
  test.each(['exec', 'port-forward', 'proxy', 'cp', 'get', 'delete'])('reads the command %s', (command) => {
    expect(load().classify(usage(command))).toBe(command);
  });

  test.each([
    ["error: unknown flag: --unknown-probe\nSee 'kubectl --help' for usage.\n", 'none'],
    ['kubectl controls the Kubernetes cluster manager.\n\n Find more information at: x\n', 'none'],
    ['error: unknown command "ex" for "kubectl"\n', 'unknown-word'],
    ['Error: flags cannot be placed before plugin name: --server=x\n', 'unknown-word'],
    ['error: open x: no such file or directory\n', 'unreadable'],
    ['', 'unreadable'],
  ])('reads %j as %s', (output, reading) => {
    expect(load().classify(output)).toBe(reading);
  });

  test.each([
    [`error: unknown flag: ${PROBE}\n`, 'no-value'],
    ['error: unknown flag: --second-probe\n', 'value'],
    [`error: invalid argument "${PROBE}" for "--tail" flag: strconv.ParseInt\n`, 'value'],
    ['error: unknown flag: --wait\n', 'not-a-flag'],
    ["error: unknown shorthand flag: 'q' in -q\n", 'not-a-flag'],
    ['panic: something else\n', 'unreadable'],
  ])('reads the arity probe %j as %s', (output, arity) => {
    expect(load().arityOf(output)).toBe(arity);
  });
});

describe('a vector with proxy', () => {
  test.each([
    [['proxy', PROBE]],
    [['get', 'proxy', '--help=false', PROBE]],
    [['exec', 'pod']],
  ])('%j may run', (argv) => {
    expect(load().isSafeToRun(argv)).toBe(true);
  });

  test.each([
    ['no unknown flag', ['proxy']],
    ['the unknown flag before the word', [PROBE, 'proxy']],
    ['the unknown flag after --', ['--', 'proxy', PROBE]],
    ['the unknown flag as the value of a flag', ['proxy', '--context', PROBE]],
  ])('with %s may not', (_name, argv) => {
    expect(load().isSafeToRun(argv)).toBe(false);
  });
});

describe('the pinned version', () => {
  test('is read from the COPY of the kubectl image', () => {
    const text = 'FROM node:24\nCOPY --from=rancher/kubectl:v1.37.2@sha256:ab /bin/kubectl /usr/local/bin/kubectl\n';
    expect(load().pinnedVersion(text)).toBe('v1.37.2');
    expect(load().pinnedVersion('FROM node:24\n# rancher/kubectl:v1.37.2\n')).toBeUndefined();
  });

  test('is in the plugin image Dockerfile', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'packages/agentic-tools/Dockerfile'), 'utf8');
    expect(load().pinnedVersion(text)).toMatch(/^v\d+\.\d+\.\d+$/);
  });

  test('is compared with what kubectl says it is', () => {
    expect(load().clientVersion('Client Version: v1.36.0\nKustomize Version: v5.8.1\n')).toBe('v1.36.0');
    expect(load().clientVersion('error: something\n')).toBeUndefined();
  });
});

describe('the exit code', () => {
  test('is 0 when no allowed vector is read as a refused command', async () => {
    const { status, output } = await check();
    expect(output).toContain('PASS');
    expect(status).toBe(0);
  });

  test('gives kubectl an allowed vector with the probe twice, so that a flag that takes one leaves the other', async () => {
    const asked: string[][] = [];
    const answer = fakeKubectl();
    await check({ kubectl: (argv) => (asked.push(argv), answer(argv)) });
    expect(asked).toContainEqual(['get', 'pods', PROBE, PROBE]);
  });

  test.each(['exec', 'port-forward', 'proxy', 'cp'])('is 1 when an allowed vector is read as %s', async (command) => {
    const kubectl = fakeKubectl((argv) => (argv[1] === 'pods' ? usage(command) : undefined));
    const { status, output } = await check({ kubectl });
    expect(output).toContain(`["get","pods"] read as ${command}`);
    expect(status).toBe(1);
  });

  test('is 1 when the answer for an allowed vector cannot be read', async () => {
    const kubectl = fakeKubectl((argv) => (argv[1] === 'pods' ? 'error: odd\n' : undefined));
    expect((await check({ kubectl })).status).toBe(1);
  });

  test('is 1 when an allowed vector may not be run', async () => {
    const { status, output } = await check({ checkArgs: () => undefined, vectors: [['--', 'proxy']] });
    expect(output).toContain('not run');
    expect(status).toBe(1);
  });

  test('is 2, and nothing else is run, when kubectl is not the pinned one', async () => {
    const asked: string[][] = [];
    const answer = fakeKubectl(undefined, 'v1.37.0');
    const { status, output } = await check({ kubectl: (argv) => (asked.push(argv), answer(argv)) });
    expect(output).toContain('v1.37.0');
    expect(asked).toEqual([['version', '--client']]);
    expect(status).toBe(2);
  });

  test('is that of the run when another version is allowed', async () => {
    const { status, output } = await check({
      kubectl: fakeKubectl(undefined, 'v1.37.0'),
      allowVersionMismatch: true,
    });
    expect(output).toContain('NOT THE PINNED');
    expect(status).toBe(0);
  });

  test('is 2 when the Dockerfile names no version', async () => {
    expect((await check({ pinned: undefined })).status).toBe(2);
  });

  test('is 2 when kubectl no longer names the command in its answer', async () => {
    const { status, output } = await check({ kubectl: fakeKubectl(() => 'error: a new wording\n') });
    expect(output).toContain('cannot read');
    expect(status).toBe(2);
  });

  test('is 2 when the guard allows no vector', async () => {
    expect((await check({ checkArgs: () => ({ error: 'refused' }) })).status).toBe(2);
  });

  const lists = (takesValue: boolean) => ({
    commands: ['get', 'delete'],
    before: [],
    after: [{ long: '--wait', takesValue }],
    logs: [],
  });
  const boolean = fakeKubectl((argv) => (argv[1] === '--wait' ? `error: unknown flag: ${PROBE}\n` : undefined));

  test('is 0 when a flag takes a value or none as the guard lists it', async () => {
    expect((await check({ kubectl: boolean, lists: lists(false) })).status).toBe(0);
  });

  test('is 1 when a flag does not take a value as the guard lists it', async () => {
    const { status, output } = await check({ kubectl: boolean, lists: lists(true) });
    expect(output).toContain('get --wait');
    expect(status).toBe(1);
  });
});

describe('what the guard newly allows is compared too, without an edit of the script', () => {
  /** `check` with the script's own vectors, built for a guard that lists `before` and `commands`. */
  const allowing = (
    first: string,
    before: Flag[],
    commands: string[],
    read: (argv: string[]) => string | undefined
  ) =>
    check({
      vectors: undefined,
      lists: { commands: ['get', 'delete', ...commands], before, after: [], logs: [] },
      checkArgs: (argv) => (argv[0] === first ? undefined : { error: 'refused' }),
      kubectl: fakeKubectl((argv) =>
        argv.includes('--second-probe') ? `error: unknown flag: ${PROBE}\n` : read(argv)
      ),
    });

  test('a flag before the command, after which kubectl reads another command', async () => {
    // As with a bare `--help`: kubectl takes the word after the flag for its value.
    const skips = (argv: string[]) => (argv[0] === '--brand-new' ? usage(argv[2]) : undefined);
    const { status, output } = await allowing('--brand-new', [{ long: '--brand-new', takesValue: false }], [], skips);
    expect(output).toContain('["--brand-new","get","exec"] read as exec');
    expect(status).toBe(1);
  });

  test('a command', async () => {
    const { status, output } = await allowing('describe', [], ['describe'], () => undefined);
    expect(output).toContain('["describe","exec"] read as exec');
    expect(status).toBe(1);
  });
});

describe('the script', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A stub kubectl that records what it was given and answers `version` with `version`. */
  function stub(version: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kubectl-stub-'));
    made.push(dir);
    const file = path.join(dir, 'kubectl');
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(
      file,
      `#!/bin/sh\nprintf '%s\\n' "$*" "KUBECONFIG=$KUBECONFIG" "HOME=$HOME" "LEAK=$LEAK" >> '${calls}'\n` +
        `echo 'Client Version: ${version}'\n`,
      { mode: 0o755 }
    );
    return { file, calls: () => fs.readFileSync(calls, 'utf8') };
  }

  const script = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
    });

  test('exits 2 with its usage when it is given no kubectl', () => {
    const result = script([]);
    expect(result.stderr).toContain('--kubectl');
    expect(result.status).toBe(2);
  });

  test('exits 2 on an option it does not know, and on a kubectl that is not there', () => {
    expect(script(['--kubctl', 'x']).status).toBe(2);
    expect(script(['--kubectl', '/nonexistent/kubectl']).status).toBe(2);
  });

  test('takes kubectl from KUBECTL, and runs it against a dead server with nothing of the caller', () => {
    const kubectl = stub('v0.0.1');
    const result = script([], { KUBECTL: kubectl.file, LEAK: 'inherited', KUBECONFIG: '/somewhere' });
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).toContain('v0.0.1');
    expect(kubectl.calls()).toContain('--server=http://127.0.0.1:1 version --client');
    expect(kubectl.calls()).toContain('KUBECONFIG=/dev/null');
    expect(kubectl.calls()).toContain('LEAK=\n');
    expect(kubectl.calls()).not.toContain(`HOME=${os.homedir()}\n`);
  });

  test('loads the guard of the repository', () => {
    const pinned = load().pinnedVersion(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/agentic-tools/Dockerfile'), 'utf8')
    ) as string;
    // The stub names no command, so the run stops at its first check of kubectl's answers: after the guard is loaded.
    const result = script(['--kubectl', stub(pinned).file]);
    expect(result.stdout + result.stderr).toContain('cannot read');
    expect(result.status).toBe(2);
  });
});

describe('a maintainer who upgrades kubectl is told of the script', () => {
  const NAME = 'scripts/kubectl-guard-differential.js';
  const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

  test('by the header of the guard', () => {
    expect(read('packages/agentic-tools/src/tools/kubectl-guard.ts')).toContain(NAME);
  });

  // The CI mirror does not receive renovate.json (scripts/mirror-rules/exclude.txt).
  test.skipIf(process.env.GITHUB_REPOSITORY === MIRROR_REPO)('by the Renovate pull request', () => {
    const rules = JSON.parse(read('renovate.json')).packageRules as Array<Record<string, unknown>>;
    const rule = rules.find((r) => (r.matchPackageNames as string[] | undefined)?.includes('rancher/kubectl'));
    expect(String(rule?.prBodyNotes)).toContain(NAME);
  });
});
