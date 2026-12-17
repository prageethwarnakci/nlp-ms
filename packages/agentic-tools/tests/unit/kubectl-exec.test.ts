/**
 * Unit tests for the argument guard of the `kubectl_exec_command` plugin tool (GitHub issues #645, #670 and #707).
 *
 * The tool runs kubectl for the commands `get` and `delete` and for no other (GitHub issue #670, OpenSpec change
 * restrict-kubectl-exec-command-to-get-and-delete), and takes only the flags of the calls the server sends through it,
 * before and after the command (GitHub issue #707, the owner's decision of 2026-12-16, OpenSpec change
 * restrict-kubectl-plugin-flags): a flag after the
 * command could read a file of the plugin pod (`-o jsonpath-file=`) or send kubectl to another server (`--server`).
 * These tests drive the handler with `executeKubectl` mocked: a refused call is not passed to the runner; an allowed
 * call is passed with exactly its arguments; an argument that holds `$` or a backtick is refused, with the reason it is
 * kept for (the text of that refusal is pinned in full: OpenSpec change keep-kubectl-guard-dollar-backtick-refusal).
 * What kubectl then does with the arguments is not tested here (the runner is mocked).
 *
 * The flag lists below are written out again on purpose, from `kubectl options` and the `--help` of `kubectl get` and
 * `kubectl delete` (kubectl v1.36.0, the version the plugin image pins), so that a mistake in the lists of the code
 * fails a test. The tables are built from short value lists, not repeated rows: Sonar's new-code duplication gate counts
 * test files.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as base from '../../src/tools/base';
import { kubectlExec } from '../../src/tools/kubectl-exec';

// Mock executeKubectl, as tools.test.ts does, so that no kubectl runs.
vi.mock('../../src/tools/base', async () => {
  const actual = await vi.importActual<typeof base>('../../src/tools/base');
  return {
    ...actual,
    executeKubectl: vi.fn(),
  };
});

const mockExecuteKubectl = vi.mocked(base.executeKubectl);

beforeEach(() => {
  mockExecuteKubectl.mockReset();
  mockExecuteKubectl.mockResolvedValue('kubectl output');
});

/** The global flags that take a value, but for the namespace, which the tool allows: long spellings (`kubectl options`). */
const GLOBAL_VALUE_FLAGS = [
  '--as', '--as-group', '--as-uid', '--as-user-extra', '--cache-dir', '--certificate-authority',
  '--client-certificate', '--client-key', '--cluster', '--context', '--kubeconfig', '--log-flush-frequency',
  '--password', '--profile', '--profile-output', '--request-timeout', '--server', '--tls-server-name', '--token',
  '--user', '--username', '--v', '--vmodule',
];
/** The other long flags that take a value: of `get` and of `delete`, and `--kuberc`. */
const COMMAND_VALUE_FLAGS = [
  '--cascade', '--chunk-size', '--dry-run', '--filename', '--grace-period', '--kuberc', '--kustomize', '--label-columns', '--raw',
  '--sort-by', '--subresource', '--template', '--timeout',
];
/** The long flags that take no value: global ones, the help flag, and those of `get` and of `delete`. */
const REFUSED_BOOLEAN_FLAGS = [
  '--disable-compression', '--insecure-skip-tls-verify', '--match-server-version', '--warnings-as-errors', '--help',
  '--all', '--all-namespaces', '--allow-missing-template-keys', '--force', '--interactive', '--no-headers', '--now',
  '--output-watch-events', '--recursive', '--server-print', '--show-kind', '--show-labels', '--show-managed-fields',
  '--watch', '--watch-only',
];
const REFUSED_LONG_FLAGS = [...GLOBAL_VALUE_FLAGS, ...COMMAND_VALUE_FLAGS, ...REFUSED_BOOLEAN_FLAGS];
const REFUSED_SHORT_FLAGS = ['-s', '-v', '-f', '-k', '-L', '-A', '-w', '-R', '-h', '-i'];

/** The two help flags, refused like every flag that is not on the list. */
const HELP_FLAGS = ['--help', '-h'];

/** The spellings of the namespace flag before the command, each with its value: the only flag that may stand there. */
const NAMESPACE_PREFIXES = [
  [], ['-n', 'default'], ['--namespace', 'default'], ['--namespace=default'], ['-ndefault'], ['-n=default'], ['-n', '--x'],
];

/** The four commands the tool refused before issue #670 (issue #645): still refused, now because they are not `get` or `delete`. */
const REFUSED_COMMANDS = ['exec', 'port-forward', 'proxy', 'cp'];

/** The message of a refusal for the command: it names the two commands the tool runs. */
const RUNS_ONLY_MESSAGE = 'kubectl_exec_command runs only these commands: get, delete';

/** The message of a refusal for a flag, a flag's value or a `--`: it says what the tool takes. */
const allowedFlagsMessage = (position: number) =>
  `kubectl_exec_command did not run kubectl: argument ${position} is not allowed. ` +
  'Before the command the tool allows only -n/--namespace. After get or delete it allows -n/--namespace, ' +
  '-o/--output (json, yaml, name, wide or jsonpath=<template>), -l/--selector, --field-selector, --ignore-not-found ' +
  'and --wait.';

const call = (args: unknown, stdin?: string) => kubectlExec.handler(stdin ? { args, stdin } : { args });

/**
 * The call is refused because its command, as given, is not `get` or `delete`: the `error` has the shape it has always had
 * (`Command '<command>' is not allowed`), the `message` names the two commands the tool runs, and kubectl is not run.
 */
async function expectRefusedCommand(args: unknown[], command: string): Promise<void> {
  expect(await call(args)).toMatchObject({
    success: false,
    error: `Command '${command}' is not allowed`,
    message: RUNS_ONLY_MESSAGE,
  });
  expect(mockExecuteKubectl).not.toHaveBeenCalled();
}

/** The call is refused because its command was not determined, for the reason given, and kubectl is not run. */
async function expectUndetermined(args: unknown[], reason: string): Promise<void> {
  expect(await call(args)).toMatchObject({
    success: false,
    error: expect.stringContaining(`Command could not be determined: ${reason}`),
    message: expect.stringContaining('only -n/--namespace may stand before it'),
  });
  expect(mockExecuteKubectl).not.toHaveBeenCalled();
}

/** The call is refused for the argument at `position`, with `error`, and kubectl is not run. */
async function expectRefusedArgument(args: string[], position: number, error: string): Promise<void> {
  expect(await call(args)).toMatchObject({ success: false, error, message: allowedFlagsMessage(position) });
  expect(mockExecuteKubectl).not.toHaveBeenCalled();
}

/** The call is refused because the flag at `position`, named as `shown`, is not one the tool allows. */
const expectRefusedFlag = (args: string[], position: number, shown: string) =>
  expectRefusedArgument(args, position, `Flag '${shown}' is not allowed`);

/**
 * Why the refusal of `$` and a backtick is kept, as its message says it (GitHub issue #677, the owner's decision of
 * 2026-12-15). Written out again on purpose, like the flag lists above, so that a change to the text in the code fails a
 * test.
 */
const DOLLAR_BACKTICK_REASON =
  "The tool refuses an argument that holds '$' or a backtick as a precaution (defence in depth), by the owner's decision of 2026-12-15 (GitHub issue #677). " +
  'Since GitHub issue #657 the runner starts kubectl itself, with an argument list: no shell sits between the plugin and kubectl, so a shell does not read an argument before kubectl receives it. ' +
  "The refusal does not ask whether an expansion would follow: it refuses the characters, so a literal '$' or backtick in an argument, for example in a Go template with '$variables', is refused too and cannot be sent through this tool.";

/**
 * The call is refused because one argument holds `$` or a backtick, at the position given, with the whole text of the
 * refusal and the reason it is kept for, and kubectl is not run.
 */
async function expectExpanding(args: unknown[], position: number, holds: string): Promise<void> {
  expect(await call(args)).toMatchObject({
    success: false,
    error: `Argument ${position} holds '$' or a backtick`,
    message: `kubectl_exec_command did not run kubectl: argument ${position} holds ${holds}. ${DOLLAR_BACKTICK_REASON}`,
  });
  expect(mockExecuteKubectl).not.toHaveBeenCalled();
}

/** The call reaches the (mocked) runner once, with exactly these arguments, and `{ stdin }` only when a stdin was given. */
async function expectPassed(args: string[], stdin?: string): Promise<void> {
  const result = await call(args, stdin);
  expect(result.error, 'the refusal, when the guard refused the call').toBeUndefined();
  expect(result).toMatchObject({ success: true, data: 'kubectl output' });
  expect(mockExecuteKubectl).toHaveBeenCalledTimes(1);
  expect(mockExecuteKubectl).toHaveBeenCalledWith(args, stdin ? { stdin } : undefined);
}

describe('kubectl_exec_command: what the handler keeps doing', () => {
  it('requires the args parameter', async () => {
    expect(await kubectlExec.handler({})).toMatchObject({ success: false, error: 'Missing required parameter: args' });
  });

  it.each([[[]], ['get pods'], [{ 0: 'get' }]])('refuses args that is not a non-empty array (%j)', async (args) => {
    expect(await kubectlExec.handler({ args })).toMatchObject({ success: false, error: 'Invalid args parameter' });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it('returns the output of kubectl and the command line in the message', async () => {
    expect(await call(['get', 'pods'])).toEqual({
      success: true,
      data: 'kubectl output',
      message: 'Successfully executed: kubectl get pods',
    });
  });

  it('returns the failure of kubectl as an unsuccessful result', async () => {
    mockExecuteKubectl.mockRejectedValue(new Error('connection refused'));

    // errorKind (GitHub issue #691) is the one field that is new; an error with no structured fields is Other. The text is as it was.
    expect(await call(['get', 'pods'])).toEqual({
      success: false,
      error: 'connection refused',
      errorKind: 'Other',
      message: 'Command failed: kubectl get pods: connection refused',
    });
  });

  it('gives kubectl the stdin when one is given, and nothing when none is', async () => {
    await expectPassed(['get', 'pods'], 'kind: ConfigMap');
    mockExecuteKubectl.mockClear();
    await expectPassed(['get', 'pods']);
  });

  it('keeps its input schema: args is required, stdin is optional', () => {
    expect(kubectlExec.definition.inputSchema).toMatchObject({
      type: 'object',
      properties: { args: { type: 'array', items: { type: 'string' } }, stdin: { type: 'string' } },
      required: ['args'],
    });
  });

  it('describes the two commands it runs and no remediation verb it does not run', () => {
    const { description, inputSchema } = kubectlExec.definition;
    const stdinDescription = String((inputSchema.properties as Record<string, { description?: string }>).stdin?.description);
    const argsDescription = String((inputSchema.properties as Record<string, { description?: string }>).args?.description);

    expect(description).toMatch(/\bget\b/);
    expect(description).toMatch(/\bdelete\b/);
    for (const text of [description, stdinDescription, argsDescription]) {
      expect(text).not.toMatch(/\b(scale|rollout|label|annotate|apply)\b/);
    }
  });

  it('names in its description every flag it allows', () => {
    const { inputSchema } = kubectlExec.definition;
    const argsDescription = String((inputSchema.properties as Record<string, { description?: string }>).args?.description);

    for (const flag of ['-n', '-o', '-l', '--field-selector', '--ignore-not-found', '--wait']) {
      expect(argsDescription).toContain(flag);
    }
    expect(argsDescription).not.toContain('-f ');
  });
});

describe('a command other than get and delete is refused wherever the tool reads the command', () => {
  describe.each(REFUSED_COMMANDS)('%s', (command) => {
    it.each(NAMESPACE_PREFIXES.map((prefix) => ({ prefix })))('is refused behind $prefix', async ({ prefix }) => {
      await expectRefusedCommand([...prefix, command, 'pod', '--', 'sh'], command);
    });
  });

  const cased = ['EXEC', 'Exec', 'PORT-FORWARD', 'Port-Forward', 'PROXY', 'Cp'];

  it.each(cased)('%s as the first argument is refused, named as given', async (word) => {
    await expectRefusedCommand([word, 'pod', '--', 'sh'], word);
  });

  it.each(cased)('%s behind -n default is refused, named as given', async (word) => {
    await expectRefusedCommand(['-n', 'default', word, 'pod', '--', 'sh'], word);
  });
});

// GitHub issue #670. The commands the issue names, and the others that run code in the plugin pod or change what kubectl does,
// reached kubectl before: the guard refused four names and passed every other word. The tool now runs `get` and `delete`
// (the two commands src/core/knowledge-ingestion-job.ts sends through it) and no other word.
describe('only get and delete are run', () => {
  /**
   * The calls of the issue's own list (observed to reach kubectl through the old guard, 2026-12-14), as written there, and the
   * call that opens an editor with a command of the caller's in the plugin pod (`edit` with a stdin, observed 2026-12-16).
   */
  const issueCalls: Array<[string, string[], string]> = [
    ['config set-credentials with an exec command', ['config', 'set-credentials', 'x', '--exec-command=/bin/sh', '--exec-api-version=client.authentication.k8s.io/v1'], 'config'],
    ['config set-cluster', ['config', 'set-cluster', 'x', '--server=https://example.invalid'], 'config'],
    ['config use-context', ['config', 'use-context', 'x'], 'config'],
    ['run with a command', ['run', 'x', '--image=busybox', '--', 'sh'], 'run'],
    ['attach', ['attach', 'x'], 'attach'],
    ['debug', ['debug', 'x', '--image=busybox'], 'debug'],
    ['apply from stdin', ['apply', '-f', '-'], 'apply'],
    ['plugin list', ['plugin', 'list'], 'plugin'],
    ['kuberc set of an alias', ['kuberc', 'set', '--section', 'aliases', '--name', 'x', '--command', 'get'], 'kuberc'],
    ['auth whoami', ['auth', 'whoami'], 'auth'],
    ['config view behind -n', ['-n', 'default', 'config', 'view'], 'config'],
    ['edit of a pod', ['edit', 'pod/p1', '-n', 'nlp-ms', '--validate=false'], 'edit'],
  ];

  it.each(issueCalls)('refuses %s and does not run kubectl', async (_name, args, command) => {
    await expectRefusedCommand(args, command);
  });

  it('refuses the edit of a pod whatever its stdin holds, and does not run kubectl', async () => {
    const result = await call(['edit', 'pod/p1', '-n', 'nlp-ms', '--validate=false'], '\r\r:!id\r:q!\r');

    expect(result).toMatchObject({ success: false, error: "Command 'edit' is not allowed", message: RUNS_ONLY_MESSAGE });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  // The verbs the tool's description named before (`scale`, `rollout restart`, `label`, `annotate`), the other commands of
  // `kubectl --help` (kubectl v1.36.1), a word that is no command of kubectl (`ex`, which a kuberc alias can give to `exec`,
  // and `kubectl-<word>` plugins), and `get` and `delete` in another letter case: kubectl compares the word letter for letter.
  const otherCommands = [
    'scale', 'rollout', 'label', 'annotate', 'describe', 'logs', 'top', 'version', 'api-resources', 'api-versions',
    'explain', 'events', 'cluster-info', 'wait', 'create', 'patch', 'replace', 'set', 'expose', 'autoscale', 'diff',
    'kustomize', 'cordon', 'uncordon', 'drain', 'taint', 'certificate', 'completion', 'options', 'alpha',
    'ex', 'foo', 'GET', 'Get', 'DELETE', 'Delete',
  ];

  it.each(otherCommands)('refuses %s as the command, alone and behind a flag, named as given', async (word) => {
    await expectRefusedCommand([word, 'pods'], word);
    await expectRefusedCommand(['-n', 'default', word, 'pods'], word);
  });

  it('refuses the command whatever is after it, and reads the command and not a later word', async () => {
    await expectRefusedCommand(['describe', 'pods', 'get'], 'describe');
    await expectRefusedCommand(['logs', 'p1', '-n', 'nlp-ms', 'delete'], 'logs');
  });

  it.each(['get', 'delete'])('runs %s, alone and behind a flag, with exactly its arguments', async (word) => {
    await expectPassed([word, 'pods', '-n', 'default']);
    mockExecuteKubectl.mockClear();
    await expectPassed(['-n', 'default', word, 'pods']);
  });
});

describe('a call whose command cannot be determined is refused', () => {
  it.each(['-- exec pod -- sh', '-- get pods'])('refuses a leading -- (%s)', async (line) => {
    await expectUndetermined(line.split(' '), "argument 0 is '--', which ends the flags before a command");
  });

  it('refuses a -- after a flag and its value, still before the command', async () => {
    await expectUndetermined(['-n', 'default', '--', 'exec', 'pod'], "argument 2 is '--'");
  });

  // Each flag that kubectl does not have, or not under that name, with how the refusal names it: a long flag by its name
  // up to `=`, a short one by two characters.
  const unknownFlags: Array<[string, string]> = [
    ['--not-a-kubectl-flag', '--not-a-kubectl-flag'],
    ['--kuberc=/tmp/rc', '--kuberc=...'],
    ['--proxy-url=http://p', '--proxy-url=...'],
    ['--request_timeout', '--request_timeout'],
    ['--NAMESPACE', '--NAMESPACE'],
    ['-x', '-x'],
    ['-hn', '-h...'],
  ];

  it.each(unknownFlags)('refuses the flag %s before the command, and names it as %s', async (flag, shown) => {
    await expectRefusedFlag([flag, 'exec', 'pod', '--', 'sh'], 0, shown);
    await expectRefusedFlag([flag, 'get', 'pods'], 0, shown);
  });

  it('refuses a lone - before the command, which is no command', async () => {
    await expectUndetermined(['-', 'get', 'pods'], 'argument 0 is not a plain command word');
  });

  it('names the position of a refused flag that follows the namespace flag and its value', async () => {
    await expectRefusedFlag(['-n', 'default', '--kuberc', '/tmp/rc', 'get', 'pods'], 2, '--kuberc');
  });

  it.each([[['-n', 'default']], [['--namespace=default']]])('refuses a call that names no command (%j)', async (args) => {
    await expectUndetermined(args, 'the call names no command');
  });

  it('refuses an empty argument before the command', async () => {
    await expectUndetermined(['', 'exec', 'pod', '--', 'sh'], 'argument 0 is empty');
    await expectUndetermined(['-n', 'default', '', 'get', 'pods'], 'argument 2 is empty');
  });

  it('takes the empty argument after -n as the value of -n, so the exec after it is refused', async () => {
    await expectRefusedCommand(['-n', '', 'exec', 'pod', '--', 'sh'], 'exec');
  });

  // A plain word is ASCII letters, digits and `-`, starting with a letter, judged before it is lower-cased: the Kelvin
  // sign (U+212A) lower-cases to the ASCII `k`, and the runner would put the Kelvin sign, not the `k`, into its command string.
  const notPlainWords: Array<[string, string]> = [
    ['a digit first', '1get'],
    ['an underscore', 'ge_t'],
    ['a semicolon', 'get;exec'],
    ['a space', 'get pods'],
    ['a non-ASCII letter', '\u00e9'],
    ['the Kelvin sign, which lower-cases to k', '\u212Aubectl'],
    // kubectl's hidden completion commands: kubectl answers `__complete get` with the completions of `get` and exits 0
    // (kubectl v1.36.0 and v1.36.1, design Live check S5), and the original scan let the call through.
    ['two leading underscores, the hidden completion command', '__complete'],
    ['two leading underscores, the hidden completion command without descriptions', '__completeNoDesc'],
  ];

  it.each(notPlainWords)('refuses a command with %s, which is not a plain word', async (_name, word) => {
    await expectUndetermined([word, 'pods'], 'argument 0 is not a plain command word');
    await expectUndetermined(['-n', 'default', word, 'pods'], 'argument 2 is not a plain command word');
  });

  // One row per value, so that vitest does not spread the array row `['exec']` into separate arguments.
  const notStrings: Array<[unknown]> = [[5], [true], [null], [{}], [['exec']]];

  it.each(notStrings)('refuses %j as the first argument, naming its position, without throwing', async (value) => {
    expect(await call([value, 'exec'])).toMatchObject({ success: false, error: 'Argument 0 is not a string' });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it.each(notStrings)('refuses %j after the command, naming its position, without throwing', async (value) => {
    expect(await call(['get', 'pods', value])).toMatchObject({ success: false, error: 'Argument 2 is not a string' });
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });

  it('says what type the argument has', async () => {
    expect(await call(['get', 5])).toMatchObject({ message: expect.stringContaining('argument 1 is a number') });
    expect(await call(['get', null])).toMatchObject({ message: expect.stringContaining('argument 1 is null') });
  });
});

describe('an argument that holds $ or a backtick is refused', () => {
  const withDollar: Array<[string, string[], number]> = [
    ['command substitution as the command', ['$(echo exec)', 'pod', '--', 'sh'], 0],
    ['a command substitution in a word, first', ['x=$(echo exec)'], 0],
    ['a command substitution in a word, after the command', ['get', 'pods', 'x=$(echo exec)'], 2],
    ['a parameter after a flag that takes a value', ['--namespace', '$@', 'get', 'exec', 'pod', '--', 'sh'], 1],
    ['a second kubectl inside a selector', ['get', 'pods', '-l', '$(kubectl exec pod -- id)'], 3],
    ['a variable name', ['get', 'pods', '$HOME'], 2],
    ['a braced variable', ['get', 'pods', '${HOME}'], 2],
    ['a lone dollar sign', ['get', 'pods', '$'], 2],
    ['a dollar sign that is only text', ['get', 'pods', '-o', 'jsonpath={$.items}'], 3],
  ];

  it.each(withDollar)('refuses %s', async (_name, args, position) => {
    await expectExpanding(args, position, "'$'");
  });

  const withBacktick: Array<[string, string[], number]> = [
    ['backticks as the command', ['`echo exec`', 'pod', '--', 'sh'], 0],
    ['a backtick inside a word', ['get', 'pods', 'a`b'], 2],
  ];

  it.each(withBacktick)('refuses %s', async (_name, args, position) => {
    await expectExpanding(args, position, 'a backtick');
  });

  it('checks every argument, left to right, before it reads the command', async () => {
    await expectExpanding(['exec', 'pod', '--', 'sh', '-c', 'echo $HOME'], 5, "'$'");
    await expectExpanding(['$x', 5], 0, "'$'");
    expect(await call([5, '$x'])).toMatchObject({ error: 'Argument 0 is not a string' });
  });

  it.each([
    [['--token', 's3cr3t-value$', 'get', 'pods']],
    [['--unknown=s3cr3t-value', 'get', 'pods']],
    [['s3cr3t-value!', 'pods']],
    [['-n', 's3cr3t-value', '--context']],
    [['get', 'pods', '--token', 's3cr3t-value']],
    [['get', 'pods', '--token=s3cr3t-value']],
    [['get', 'pods', '-ss3cr3t-value']],
    [['get', 'pods', '-o', 'jsonpath-file=/s3cr3t-value']],
    [['get', 'pods', '-f', '/s3cr3t-value']],
  ])('names a position and a character, never the argument (%j)', async (args) => {
    const result = await call(args);

    expect(result).toMatchObject({ success: false });
    expect(JSON.stringify(result)).not.toContain('s3cr3t-value');
    expect(mockExecuteKubectl).not.toHaveBeenCalled();
  });
});

describe('a call that passes every check is passed to the runner', () => {
  const namespace = 'nlp-ms';
  const job = 'kb-ingest-5f3a';

  // The four call shapes of the knowledge ingestion job runner (src/core/knowledge-ingestion-job.ts, one
  // invokePluginTool call of kubectl_exec_command each), written out as they are there.
  const runnerCalls: Array<[string, string[]]> = [
    [
      'the status poll',
      ['get', `job/${job}`, '-n', namespace, '-o', 'jsonpath={.status.conditions[?(@.status=="True")].type}'],
    ],
    [
      'the lookup of the succeeded pod',
      [
        'get', 'pods', '-n', namespace, '-l', `job-name=${job}`, '--field-selector=status.phase=Succeeded',
        '-o', 'jsonpath={.items[*].metadata.name}',
      ],
    ],
    [
      'the pod diagnostics',
      [
        'get', 'pods', '-n', namespace, '-l', `job-name=${job}`,
        '-o', 'jsonpath={range .items[*]}{.metadata.name}{"="}{.status.phase}{" "}{end}',
      ],
    ],
    ['the Job cancel', ['delete', `job/${job}`, '-n', namespace, '--ignore-not-found=true', '--wait=false']],
  ];

  it.each(runnerCalls)('the runner call shape %s is passed to the runner with exactly its arguments', async (_name, args) => {
    await expectPassed(args);
  });

  it.each(NAMESPACE_PREFIXES.slice(1).map((prefix) => ({ prefix })))('get behind $prefix is passed to the runner', async ({ prefix }) => {
    await expectPassed([...prefix, 'get', 'pods']);
  });

  it.each([
    [['get', 'pod', 'exec', '-n', 'default']],
    [['delete', 'pod', 'proxy']],
    [['get', 'pods', 'cp']],
    [['delete', 'job/exec', 'port-forward']],
    [['get', 'pods', '']],
  ])('what follows an allowed command is not read as a command (%j)', async (args) => {
    await expectPassed(args);
  });
});

// The guard reads the argument after a flag that takes a value as that value, whatever the word is, as kubectl does: in a
// live check with kubectl v1.36.1, `-n exec get --help` printed the help of `get` (design D2 of the change of #645).
describe('a refused word as the value of a flag is a value, not a command', () => {
  const separate = ['-n', '--namespace'].flatMap((flag) => REFUSED_COMMANDS.map((word) => [flag, word]));

  it.each(separate)('%s %s get pods is read as the command get', async (flag, word) => {
    await expectPassed([flag, word, 'get', 'pods']);
  });

  const joinedValue = REFUSED_COMMANDS.flatMap((word) => ['--namespace=', '-n=', '-n'].map((flag) => `${flag}${word}`));

  it.each(joinedValue)('%s get pods is read as the command get', async (flag) => {
    await expectPassed([flag, 'get', 'pods']);
  });

  it('takes one argument per flag, so a refused word after the value is still the command', async () => {
    await expectRefusedCommand(['-n', 'exec', 'exec', 'pod', '--', 'sh'], 'exec');
  });
});

// Review finding CR-001 of issue #645: kubectl's lookup of the command reads a help flag with no value as taking the next
// argument, so `--help get exec --help=false` was `get` to a reader and `exec` to kubectl. A help flag is now refused
// wherever it stands, like every flag that is not on the list.
describe('a help flag is refused wherever it stands', () => {
  it.each(HELP_FLAGS)('%s alone, before the command and after it', async (help) => {
    await expectRefusedFlag([help], 0, help);
    await expectRefusedFlag([help, 'get', 'exec', '--help=false', 'pod', '--', 'sh'], 0, help);
    await expectRefusedFlag(['-n', 'default', help], 2, help);
    await expectRefusedFlag(['get', 'pods', help], 2, help);
  });
});

// GitHub issue #707. `get` took `-o jsonpath-file=<path>`, which prints the file the path names (the ServiceAccount token
// of the pod among them), and `--server`, which sends kubectl to the server the argument names.
describe('a flag that is not on the list is refused before the command and after it', () => {
  it.each(REFUSED_LONG_FLAGS)('%s, with its value apart or after =', async (flag) => {
    await expectRefusedFlag(['get', 'pods', flag, 'x'], 2, flag);
    await expectRefusedFlag(['delete', 'job/x', `${flag}=x`], 2, `${flag}=...`);
    await expectRefusedFlag([flag, 'x', 'get', 'pods'], 0, flag);
    await expectRefusedFlag([`${flag}=x`, 'delete', 'job/x'], 0, `${flag}=...`);
  });

  it.each(REFUSED_SHORT_FLAGS)('%s, with its value apart, attached or after =', async (flag) => {
    await expectRefusedFlag(['get', 'pods', flag, 'x'], 2, flag);
    await expectRefusedFlag(['delete', 'job/x', `${flag}x`], 2, `${flag}...`);
    await expectRefusedFlag(['get', 'pods', `${flag}=x`], 2, `${flag}...`);
    await expectRefusedFlag([flag, 'get', 'pods'], 0, flag);
  });

  // The flags of the three runs of the issue, as they were sent.
  it.each([
    [['get', 'pods', '-n', 'nlp-ms', '--server=http://127.0.0.1:8099'], 4, '--server=...'],
    [['get', 'pods', '-n', 'nlp-ms', '--kubeconfig=/dev/stdin'], 4, '--kubeconfig=...'],
  ] as Array<[string[], number, string]>)('refuses the call of the issue %j', async (args, position, shown) => {
    await expectRefusedFlag(args, position, shown);
  });

  // Flags the tool allows after the command, which may not stand before it: kubectl's lookup of the command reads a
  // boolean written without a value there as taking the next argument.
  it.each([
    [['-o', 'json', 'get', 'pods'], '-o'],
    [['-ojson', 'get', 'pods'], '-o...'],
    [['--output=json', 'get', 'pods'], '--output=...'],
    [['-l', 'a=b', 'get', 'pods'], '-l'],
    [['--selector=a=b', 'get', 'pods'], '--selector=...'],
    [['--field-selector=a=b', 'get', 'pods'], '--field-selector=...'],
    [['--ignore-not-found', 'delete', 'job/x'], '--ignore-not-found'],
    [['--wait', 'get', 'exec', 'pod'], '--wait'],
    [['--wait=false', 'delete', 'job/x'], '--wait=...'],
    [['-f', '-', 'delete'], '-f'],
  ])('refuses %j, a flag of the command in front of the command', async (args, shown) => {
    await expectRefusedFlag(args, 0, shown);
  });

  // A cluster of short flags: the first letter decides, and no allowed short flag takes no value.
  it.each(['-wn', '-Aojson', '-Rf-', '-hojson'])('refuses the cluster %s', async (cluster) => {
    await expectRefusedFlag(['get', 'pods', cluster], 2, `${cluster.slice(0, 2)}...`);
  });

  // kubectl takes `_` for `-` in the name of a flag. The tool compares the name as given, so these are refused.
  it.each(['--field_selector', '--ignore_not_found', '--Namespace', '--OUTPUT'])('refuses %s', async (flag) => {
    await expectRefusedFlag(['get', 'pods', flag], 2, flag);
  });

  it('refuses a refused flag that follows a flag that takes no value', async () => {
    await expectRefusedFlag(['delete', 'job/x', '--wait', '--server=x'], 3, '--server=...');
    await expectRefusedFlag(['delete', 'job/x', '--ignore-not-found', '-s', 'x'], 3, '-s');
  });
});

/** Each way of writing a flag that takes a value, with the name the refusal gives it. */
const spellings = (short: string, long: string, value: string): Array<{ args: string[]; name: string }> => [
  { args: [short, value], name: short },
  { args: [`${short}${value}`], name: short },
  { args: [`${short}=${value}`], name: short },
  { args: [long, value], name: long },
  { args: [`${long}=${value}`], name: long },
];

describe('the output format', () => {
  const allowed = ['json', 'yaml', 'name', 'wide', 'jsonpath={.items[*].metadata.name}'];
  const refused = [
    'jsonpath-file=/var/run/secrets/kubernetes.io/serviceaccount/token', 'go-template-file=/etc/x', 'templatefile=/etc/x',
    'custom-columns-file=/etc/x', 'go-template={{.}}', 'template={{.}}', 'custom-columns=N:.metadata.name',
    'jsonpath-as-json={.items}', 'jsonpath-file', 'jsonpath', 'kyaml', 'JSON', 'json ', ' json',
  ];

  it.each(allowed.flatMap((value) => spellings('-o', '--output', value)))('runs $args', async ({ args }) => {
    await expectPassed(['get', 'pods', ...args]);
  });

  it.each(refused.flatMap((value) => spellings('-o', '--output', value)))('refuses $args', async ({ args, name }) => {
    await expectRefusedArgument(['get', 'pods', ...args], 2, `Flag '${name}' is not allowed with this value`);
  });

  it('refuses an empty format, and `-o=`, whose value is `=`', async () => {
    await expectRefusedArgument(['get', 'pods', '-o', ''], 2, "Flag '-o' is not allowed with this value");
    await expectRefusedArgument(['get', 'pods', '--output='], 2, "Flag '--output' is not allowed with this value");
    await expectRefusedArgument(['get', 'pods', '-o='], 2, "Flag '-o' is not allowed with this value");
  });

  it('refuses a refused format whether an allowed one comes before it or after it', async () => {
    await expectRefusedArgument(['get', 'pods', '-o', 'json', '-ojsonpath-file=/x'], 4, "Flag '-o' is not allowed with this value");
    await expectRefusedArgument(['get', 'pods', '-ojsonpath-file=/x', '-o', 'json'], 2, "Flag '-o' is not allowed with this value");
  });
});

// The server passes no `-f`, so the flag is refused with every value, `-` (the stdin of the call) included.
describe('-f and --filename are refused, the stdin of the call included', () => {
  it.each(spellings('-f', '--filename', '-'))('refuses delete $args', async ({ args, name }) => {
    const shown = args.length === 2 ? name : `${name}${name.startsWith('--') ? '=' : ''}...`;
    await expectRefusedFlag(['delete', ...args], 1, shown);
  });
});

describe('the other allowed flags are passed to the runner', () => {
  it.each([
    ...spellings('-n', '--namespace', 'default'),
    ...spellings('-l', '--selector', 'job-name=x'),
    { args: ['--field-selector', 'status.phase=Succeeded'] },
    { args: ['--field-selector=status.phase!=Succeeded'] },
    { args: ['--ignore-not-found'] },
    { args: ['--ignore-not-found=true'] },
    { args: ['--wait'] },
    { args: ['--wait=false'] },
  ])('delete pods $args', async ({ args }) => {
    await expectPassed(['delete', 'pods', ...args]);
  });

  // kubectl reads the argument after a flag that takes a value as that value, so it is not a flag of the call.
  it.each([
    [['get', 'pods', '-l', '--server=x']],
    [['get', 'pods', '--namespace', '--kubeconfig=/x']],
    [['get', 'pods', '--field-selector', '-s']],
    [['get', 'pods', '-l', '--']],
  ])('takes the argument after a flag that takes a value as that value (%j)', async (args) => {
    await expectPassed(args);
  });

  it.each(['-n', '--namespace', '-o', '--output', '-l', '--selector', '--field-selector'])(
    'refuses %s as the last argument, because it needs a value',
    async (flag) => {
      await expectRefusedArgument(['get', 'pods', flag], 2, `Flag '${flag}' needs a value`);
    }
  );
});

describe('a -- after the command is refused', () => {
  it.each([
    [['get', 'pods', '--'], 2],
    [['delete', '--', 'pod'], 1],
    [['get', '--', 'pods', '--server=x'], 1],
  ] as Array<[string[], number]>)('refuses %j', async (args, position) => {
    await expectRefusedArgument(args, position, `Argument ${position} is '--', which is not allowed`);
  });
});
