/**
 * GitHub issue #657 (OpenSpec change run-plugin-kubectl-without-a-shell): the plugin starts the kubectl executable
 * itself, with an argument list, and not through a shell.
 *
 * These tests start real processes. A fake `kubectl`, a small Node script, is first on PATH. It writes the argument list
 * it received to `argv.json` in the work directory of the test and, when the test asks for it, the text it read on its
 * standard input to `stdin.txt`. The assertions are on that recorded list, which is what kubectl receives, and not on a
 * quoted string. A payload that holds `$(touch <canary>)`, or a backtick pair around `touch <canary>`, creates `<canary>`
 * when a shell expands it, so the payload tests also assert that `<canary>` does not exist afterwards.
 *
 * The payload table holds four values that a shell expands inside double quotes (`$(...)`, a backtick pair, `$NAME` and
 * a backslash before `$(...)`) and seven that a shell does not expand: those stay in the table as regression pins. The
 * tables are built from short value lists, not repeated rows: Sonar's new-code duplication gate counts test files.
 *
 * Two groups pin text that differs from the shell runner on purpose (proposal.md, "What changes for a caller"): kubectl
 * missing from PATH, and the echo of the command line in the error of a failed call without stdin. The groups "what the
 * runner keeps" and "the output of a call" pin the behaviour that proposal.md lists as kept: stdout, stderr, exit code,
 * timeout, the output limit of a call without stdin, a non-string element and a NUL byte.
 *
 * The last group (GitHub issue #678) gives the fake kubectl a stdin that it exits without reading. A stdin larger than
 * the pipe holds can leave a write pending when kubectl is gone, and that write can fail (with `EPIPE` in the runs made
 * on macOS when the group was written). The group asserts the result of the call, which `executeKubectl` settles in the
 * `close` handler of the process as before, and that no `uncaughtException` is raised.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeKubectl } from '../../../src/tools/base';
import type { KubectlConfig } from '../../../src/tools/base';
import { kubectlLogs } from '../../../src/tools/kubectl-logs';
import { kubectlGetResourceJson } from '../../../src/tools/kubectl-get-resource-json';
import { kubectlApply } from '../../../src/tools/kubectl-apply';
import { kubectlExec } from '../../../src/tools/kubectl-exec';

/**
 * The fake kubectl. FAKE_KUBECTL_DIR is the directory it writes to; the other FAKE_KUBECTL_* variables say what it does.
 * READ_STDIN=1 makes it read its standard input (a call without stdin leaves that pipe open, so it does not read
 * otherwise). STDOUT, STDOUT_TIMES and STDERR are what it prints. SLEEP_MS is how long it stays alive, at most 3000, so
 * that it ends by itself after a test of a timeout. EXIT is its exit code.
 */
const FAKE_KUBECTL_SOURCE = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const env = process.env;
const dir = env.FAKE_KUBECTL_DIR;
fs.writeFileSync(path.join(dir, 'argv.json'), JSON.stringify(process.argv.slice(2)));
function finish() {
  if (env.FAKE_KUBECTL_STDOUT) process.stdout.write(env.FAKE_KUBECTL_STDOUT.repeat(Number(env.FAKE_KUBECTL_STDOUT_TIMES || 1)));
  if (env.FAKE_KUBECTL_STDERR) process.stderr.write(env.FAKE_KUBECTL_STDERR);
  const stay = Math.min(Number(env.FAKE_KUBECTL_SLEEP_MS || 0), 3000);
  setTimeout(() => { process.exitCode = Number(env.FAKE_KUBECTL_EXIT || 0); }, stay);
}
if (env.FAKE_KUBECTL_READ_STDIN === '1') {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { text += chunk; });
  process.stdin.on('end', () => {
    fs.writeFileSync(path.join(dir, 'stdin.txt'), text);
    finish();
  });
} else {
  finish();
}
`;

interface Payload {
  name: string;
  make: (canary: string) => string;
}

/** Short values, one line each. The first four are expanded by a shell inside double quotes; the other seven are not. */
const PAYLOADS: Payload[] = [
  { name: 'command substitution', make: (c) => `$(touch ${c})` },
  { name: 'backtick pair', make: (c) => '`touch ' + c + '`' },
  { name: 'variable reference', make: () => '$NLP_657_VALUE' },
  { name: 'backslash before a substitution', make: (c) => `\\$(touch ${c})` },
  { name: 'semicolon', make: (c) => `a;touch ${c}` },
  { name: 'double ampersand', make: (c) => `a&&touch ${c}` },
  { name: 'pipe', make: (c) => `a|touch ${c}` },
  { name: 'newline', make: (c) => `a\ntouch ${c}` },
  { name: 'single quote', make: () => "a'b" },
  { name: 'double quote', make: () => 'a"b' },
  { name: 'backslash', make: () => 'a\\b' },
];

const holdsDollarOrBacktick = ({ make }: Payload): boolean => {
  const text = make('canary');
  return text.includes('$') || text.includes('`');
};
/** The payloads that the guard of kubectl_exec_command lets through, and those it refuses. */
const GUARD_LETS_THROUGH = PAYLOADS.filter((payload) => !holdsDollarOrBacktick(payload));
const GUARD_REFUSES = PAYLOADS.filter(holdsDollarOrBacktick);

let root: string;
let fakeBin: string;
let shellBin: string;
let workDir: string;
let canary: string;
let savedPath: string | undefined;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kubectl-no-shell-'));
  fakeBin = path.join(root, 'bin');
  shellBin = path.join(root, 'shell-bin');
  fs.mkdirSync(fakeBin);
  fs.mkdirSync(shellBin);
  // A package.json beside the fake makes it a CommonJS script wherever os.tmpdir() is.
  fs.writeFileSync(path.join(fakeBin, 'package.json'), '{"type":"commonjs"}\n');
  fs.writeFileSync(path.join(fakeBin, 'kubectl'), FAKE_KUBECTL_SOURCE);
  fs.chmodSync(path.join(fakeBin, 'kubectl'), 0o755);
  // A directory that holds a shell and no kubectl.
  fs.symlinkSync('/bin/sh', path.join(shellBin, 'sh'));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(root, 'case-'));
  canary = path.join(workDir, 'canary');
  savedPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${savedPath ?? ''}`;
  process.env.FAKE_KUBECTL_DIR = workDir;
  process.env.NLP_657_VALUE = 'expanded-by-the-shell';
});

afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  delete process.env.NLP_657_VALUE;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('FAKE_KUBECTL_')) delete process.env[name];
  }
});

/** Tells the fake kubectl what to do: FAKE_KUBECTL_<NAME> is set for each entry. */
function fake(settings: Record<string, string>): void {
  for (const [name, value] of Object.entries(settings)) process.env[`FAKE_KUBECTL_${name}`] = value;
}

function readFromWorkDir(name: string): string | undefined {
  const file = path.join(workDir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
}

/**
 * What the fake kubectl recorded in this test (`args` is undefined when it did not start, `stdin` when it did not read
 * its standard input), and whether the canary file exists.
 */
function observed(): { args?: string[]; stdin?: string; canaryExists: boolean } {
  const argv = readFromWorkDir('argv.json');
  return {
    args: argv === undefined ? undefined : (JSON.parse(argv) as string[]),
    stdin: readFromWorkDir('stdin.txt'),
    canaryExists: fs.existsSync(canary),
  };
}

/** The call rejects with an error whose message is `message`. The other properties that Node adds to an error are not compared. */
const rejectsWithMessage = (call: Promise<unknown>, message: string): Promise<void> =>
  expect(call).rejects.toMatchObject({ message });

const RECEIVED = 'the fake kubectl received the argument list and the canary does not exist';

describe('executeKubectl: each argument is one argument of kubectl', () => {
  test.each(PAYLOADS)(`without stdin, $name: ${RECEIVED}`, async ({ make }) => {
    const payload = make(canary);

    await executeKubectl(['get', payload, 'x']);

    expect(observed()).toEqual({ args: ['get', payload, 'x'], canaryExists: false });
  });

  test.each(PAYLOADS)(`with stdin, $name: ${RECEIVED}, and it read the stdin`, async ({ make }) => {
    fake({ READ_STDIN: '1' });
    const payload = make(canary);

    await executeKubectl(['get', payload, 'x'], { stdin: 'manifest' });

    expect(observed()).toEqual({ args: ['get', payload, 'x'], stdin: 'manifest', canaryExists: false });
  });

  test('kubeconfig, context and namespace come first, each after its flag, in that order', async () => {
    await executeKubectl(['get', 'pods'], { kubeconfig: '/k/config', context: 'ctx', namespace: 'ns' });

    expect(observed().args).toEqual(['--kubeconfig', '/k/config', '--context', 'ctx', '--namespace', 'ns', 'get', 'pods']);
  });

  test.each(PAYLOADS)(`$name as kubeconfig, context and namespace: ${RECEIVED}`, async ({ make }) => {
    const payload = make(canary);

    await executeKubectl(['get', 'pods'], { kubeconfig: payload, context: payload, namespace: payload });

    expect(observed()).toEqual({
      args: ['--kubeconfig', payload, '--context', payload, '--namespace', payload, 'get', 'pods'],
      canaryExists: false,
    });
  });
});

/** A manifest that holds the payloads of the table that a shell expands. */
const manifestFor = (c: string): string =>
  ['apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: cm-657', 'data:', `  note: "$(touch ${c})"`, '  tick: "`touch ' + c + '`"', ''].join('\n');

interface ToolCall {
  title: string;
  /** The payloads the call is run with: the whole table unless the guard of the tool refuses some. */
  payloads?: Payload[];
  run: (payload: string, c: string) => Promise<unknown>;
  args: (payload: string) => string[];
  stdin?: (c: string) => string;
}

const TOOL_CALLS: ToolCall[] = [
  {
    title: 'kubectl_logs, resource',
    run: (p) => kubectlLogs.handler({ resource: p, namespace: 'ns' }),
    args: (p) => ['logs', p, '-n', 'ns'],
  },
  {
    title: 'kubectl_logs, namespace',
    run: (p) => kubectlLogs.handler({ resource: 'pod/x', namespace: p }),
    args: (p) => ['logs', 'pod/x', '-n', p],
  },
  {
    title: 'kubectl_logs, one of args',
    run: (p) => kubectlLogs.handler({ resource: 'pod/x', namespace: 'ns', args: ['--tail=5', p] }),
    args: (p) => ['logs', 'pod/x', '-n', 'ns', '--tail=5', p],
  },
  {
    title: 'kubectl_get_resource_json, resource',
    run: (p) => kubectlGetResourceJson.handler({ resource: p, namespace: 'ns' }),
    args: (p) => ['get', p, '-o', 'json', '-n', 'ns'],
  },
  {
    title: 'kubectl_get_resource_json, namespace',
    run: (p) => kubectlGetResourceJson.handler({ resource: 'pod/x', namespace: p }),
    args: (p) => ['get', 'pod/x', '-o', 'json', '-n', p],
  },
  {
    title: 'kubectl_apply, namespace, with a manifest on stdin',
    run: (p, c) => kubectlApply.handler({ manifest: manifestFor(c), namespace: p }),
    args: (p) => ['apply', '-f', '-', '-n', p],
    stdin: manifestFor,
  },
  {
    title: 'kubectl_exec_command, args, without stdin',
    payloads: GUARD_LETS_THROUGH,
    run: (p) => kubectlExec.handler({ args: ['get', p] }),
    args: (p) => ['get', p],
  },
  {
    title: 'kubectl_exec_command, args, with stdin',
    payloads: GUARD_LETS_THROUGH,
    run: (p) => kubectlExec.handler({ args: ['get', p], stdin: 'manifest' }),
    args: (p) => ['get', p],
    stdin: () => 'manifest',
  },
];

describe.each(TOOL_CALLS)('$title', ({ payloads = PAYLOADS, run, args, stdin }) => {
  test.each(payloads)(`$name: ${RECEIVED}`, async ({ make }) => {
    fake(stdin ? { READ_STDIN: '1', STDOUT: '{}' } : { STDOUT: '{}' });
    const payload = make(canary);

    const result = await run(payload, canary);

    expect(result).toMatchObject({ success: true });
    expect(observed()).toEqual({ args: args(payload), stdin: stdin?.(canary), canaryExists: false });
  });
});

describe('kubectl_exec_command refuses an argument that holds $ or a backtick before kubectl starts', () => {
  test.each(GUARD_REFUSES)('$name: the call fails with the guard error and the fake kubectl did not start', async ({ make }) => {
    const result = await kubectlExec.handler({ args: ['get', make(canary)] });

    expect(result).toMatchObject({ success: false, error: "Argument 1 holds '$' or a backtick" });
    expect(observed()).toEqual({ canaryExists: false });
  });
});

interface Mode {
  mode: string;
  config: KubectlConfig;
  settings: Record<string, string>;
  /** The message of the call that fails when kubectl exits 3 with `boom` on stderr. */
  failed: string;
}

const MODES: Mode[] = [
  { mode: 'without stdin', config: {}, settings: {}, failed: 'Command failed: kubectl get pods\nboom\n' },
  { mode: 'with stdin', config: { stdin: 'manifest' }, settings: { READ_STDIN: '1' }, failed: 'kubectl command failed: boom\n' },
];

describe.each(MODES)('executeKubectl $mode: what the runner keeps', ({ config, settings, failed }) => {
  test('returns stdout with the whitespace around it removed', async () => {
    fake({ ...settings, STDOUT: '\n  ready  \n\n' });

    await expect(executeKubectl(['get', 'pods'], config)).resolves.toBe('ready');
  });

  test.each(['Warning: deprecated api', 'No resources found in default namespace.'])(
    'returns stdout when kubectl exits 0 and stderr is "%s"',
    async (stderr) => {
      fake({ ...settings, STDOUT: 'items\n', STDERR: `${stderr}\n` });

      await expect(executeKubectl(['get', 'pods'], config)).resolves.toBe('items');
    }
  );

  test('rejects with kubectl command failed and the stderr when kubectl exits 0 and stderr holds other text', async () => {
    fake({ ...settings, STDOUT: 'items\n', STDERR: 'error: unknown flag\n' });

    await rejectsWithMessage(executeKubectl(['get', 'pods'], config), 'kubectl command failed: error: unknown flag\n');
  });

  test('a non-zero exit with boom on stderr rejects with the failure message of the call', async () => {
    fake({ ...settings, STDOUT: 'out\n', STDERR: 'boom\n', EXIT: '3' });

    await rejectsWithMessage(executeKubectl(['get', 'pods'], config), failed);
  });

  test('with a timeout of 300 ms the call rejects in under 2.5 s while kubectl stays alive for 3 s', async () => {
    fake({ ...settings, SLEEP_MS: '3000' });
    const started = Date.now();

    await expect(executeKubectl(['get', 'pods'], { ...config, timeout: 300 })).rejects.toThrow();

    expect(Date.now() - started).toBeLessThan(2500);
  });

  test('passes a non-string element and an empty string as empty arguments', async () => {
    fake(settings);
    const args = ['get', 123, null, undefined, {}, true, '', 'pods'] as unknown as string[];

    await executeKubectl(args, config);

    expect(observed().args).toEqual(['get', '', '', '', '', '', '', 'pods']);
  });

  test('rejects an argument that holds a NUL byte, and the fake kubectl did not start', async () => {
    fake(settings);

    await expect(executeKubectl(['get', 'a\u0000b'], config)).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });

    expect(observed().args).toBeUndefined();
  });
});

describe('executeKubectl: the output of a call', () => {
  // Node's default maxBuffer for execFile is 1 MiB: without the 100 MB the runner sets, this output is rejected.
  test('without stdin returns an output of 1.5 MiB', async () => {
    fake({ STDOUT: 'x'.repeat(1024), STDOUT_TIMES: '1536' });

    await expect(executeKubectl(['get', 'pods'])).resolves.toHaveLength(1024 * 1536);
  });

  test('with stdin and no stderr, a failed call carries stdout as its message', async () => {
    fake({ READ_STDIN: '1', STDOUT: 'stdout text\n', EXIT: '1' });

    await rejectsWithMessage(executeKubectl(['get', 'pods'], { stdin: 'manifest' }), 'kubectl command failed: stdout text\n');
  });
});

describe('executeKubectl: the text that differs from the shell runner on purpose, pinned for the runner that starts kubectl itself', () => {
  test('a failed call without stdin shows the arguments joined by single spaces', async () => {
    fake({ EXIT: '1', STDERR: 'boom\n' });

    await rejectsWithMessage(executeKubectl(['get', 'a b']), 'Command failed: kubectl get a b\nboom\n');
  });

  describe('when PATH holds a shell and no kubectl', () => {
    beforeEach(() => {
      process.env.PATH = shellBin;
    });

    test('a call without stdin rejects with the kubectl binary not found text', async () => {
      await rejectsWithMessage(
        executeKubectl(['get', 'pods']),
        "kubectl binary not found. Please install kubectl and ensure it's in your PATH."
      );
    });

    test('a call with stdin rejects with the spawn ENOENT error of Node', async () => {
      await expect(executeKubectl(['get', 'pods'], { stdin: 'manifest' })).rejects.toThrow(/spawn kubectl ENOENT/);
    });
  });
});

describe('executeKubectl with stdin: kubectl exits before it has read the input (#678)', () => {
  // The fake kubectl reads no stdin here (READ_STDIN is off). The errors below are those that reach the handlers of
  // `uncaughtException` in this process, which is where an `error` event of kubectl's stdin goes when nothing listens.
  let uncaught: Error[] = [];
  const recordUncaught = (error: Error): void => {
    uncaught.push(error);
  };
  /** A pause after the call settles, for an `error` event that Node emits on a later turn of its event loop. */
  const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

  beforeEach(() => {
    uncaught = [];
    process.on('uncaughtException', recordUncaught);
  });

  afterEach(() => {
    process.off('uncaughtException', recordUncaught);
  });

  describe.each([1_000, 1_000_000])('with a stdin of %i bytes', (bytes) => {
    const config: KubectlConfig = { stdin: 'x'.repeat(bytes) };

    test('kubectl exits 1 with boom on stderr: the call rejects with it, and no exception is uncaught', async () => {
      fake({ STDERR: 'boom\n', EXIT: '1' });

      await rejectsWithMessage(executeKubectl(['apply', '-f', '-'], config), 'kubectl command failed: boom\n');
      await pause();

      expect(uncaught).toEqual([]);
    });

    test('kubectl exits 0: the call resolves with its stdout, and no exception is uncaught', async () => {
      fake({ STDOUT: 'applied\n' });

      await expect(executeKubectl(['apply', '-f', '-'], config)).resolves.toBe('applied');
      await pause();

      expect(uncaught).toEqual([]);
    });
  });

  test('the timeout ends a call whose kubectl is still running, and no exception is uncaught', async () => {
    fake({ SLEEP_MS: '3000' });

    await expect(
      executeKubectl(['apply', '-f', '-'], { stdin: 'x'.repeat(1_000_000), timeout: 300 })
    ).rejects.toThrow(/^kubectl command failed:/);
    await pause();

    expect(uncaught).toEqual([]);
  });
});
