/**
 * Unit Test: `create eks` in scripts/kubernetes.nu (run by `./nlp.nu create kubernetes aws`) gives the AWS keys it was
 * given to every tool it starts (GitHub issue #577, found while fixing #553: not about file modes, a gap in the same function).
 *
 * `create eks` takes AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY from its environment, or asks for them with `input`. It
 * checked them and wrote them to .env, but it kept what was typed in local variables and never assigned it to $env, as
 * `create upcloud` does with what it asks for. So `aws sts get-caller-identity`, `eksctl create cluster`, `eksctl create
 * addon`, `kubectl patch`, `eksctl utils associate-iam-oidc-provider` and `aws eks describe-cluster` started with the
 * environment the process had before the prompts, not with the keys the user typed: the AWS CLI and eksctl fell back to
 * their default credential chain (a profile under ~/.aws, an instance role) or failed to authenticate.
 *
 * Now, once both keys are checked and written to .env, `create eks` exports them. Keys that came from the environment stay
 * as they are, and nothing is asked for them. Two empty answers mean that no key was given (issue #553), so nothing is
 * exported then: the tools go on with the environment the process had, and the script adds no blank key to it. A refused answer ends the
 * run before any tool starts, so no tool can have been given a key.
 *
 * The real nlp.nu and every script under scripts/ run in nushell, copied byte for byte into a sandbox project root (see
 * _helpers/nlp-ms-nu.ts), with `input` shadowed so that no prompt needs a terminal. Stub `aws`, `eksctl` and `kubectl` first
 * on PATH record every call and, with it, what the two key variables held in the environment the call started with. A call
 * without that record fails the test (`seenKeys`), so a call nothing recorded cannot pass as one that saw the keys. Every
 * key is a made-up fixture.
 *
 * nushell comes from devbox (devbox.json); see _helpers/nu-suite.ts.
 */

import { describe, expect, test } from 'vitest';
import { RECORDING_STUB } from '../ci/_helpers/bash-function';
import { answerPrompts, nlpNuProject, type NuRun } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const TYPED = { id: 'fake-typed-key-id-577', secret: 'fake-typed-secret-577/aaaa1111bbbb2222' };
const FROM_ENV = { id: 'fake-env-key-id-577', secret: 'fake-env-secret-577/cccc3333dddd4444' };

/** Separates a call's name and its arguments in a line of $STUB_CALLS (RECORDING_STUB writes it). */
const ARGUMENT_SEPARATOR = '\u001f';
/** Separates the call and the two key states in a line of $STUB_CALLS.keys. */
const FIELD_SEPARATOR = '\u001e';

/**
 * RECORDING_STUB, plus one line per call in $STUB_CALLS.keys: the call as RECORDING_STUB logged it, then what the two AWS key
 * variables held in the environment the call started with ("unset", or "set:<value>", which tells a variable that is set to
 * nothing from one that is not set), separated by U+001E. `answer` is shell that prints what the real tool would.
 */
const keysStub = (answer = ''): string =>
  RECORDING_STUB.replace(/exit 0\n$/, () =>
    [
      'if [ -n "${AWS_ACCESS_KEY_ID+x}" ]; then id="set:$AWS_ACCESS_KEY_ID"; else id=unset; fi',
      'if [ -n "${AWS_SECRET_ACCESS_KEY+x}" ]; then secret="set:$AWS_SECRET_ACCESS_KEY"; else secret=unset; fi',
      'printf \'%s\\036%s\\036%s\\n\' "$line" "$id" "$secret" >> "$STUB_CALLS.keys"',
      answer,
      'exit 0',
      '',
    ].join('\n')
  );

/** What `aws` prints for the two calls `create eks` reads: the account id (`sts`) and the OIDC issuer URL (`describe-cluster`). */
const AWS_ANSWERS = [
  'case "$*" in',
  '  *sts*) echo 123456789012 ;;',
  '  *describe-cluster*) echo https://oidc.eks.us-east-1.amazonaws.com/id/FAKEOIDC577 ;;',
  'esac',
].join('\n');

const suite = nuSuite('kubernetes-nu-eks-aws-keys', { aws: keysStub(AWS_ANSWERS), eksctl: keysStub(), kubectl: keysStub() });

/** A prelude (see `answerPrompts`) whose `input` fails the run, saying so, as soon as `create eks` asks anything. */
const NO_PROMPTS = 'def input [prompt?: string, --suppress-output] { error make { msg: $"PROMPTED: ($prompt | default "")" } }\n';

/** `./nlp.nu create kubernetes aws --name itest` with `env` as its environment and `prelude` in front of nlp.nu. */
const createEks = (name: string, env: Record<string, string>, prelude: string): NuRun =>
  suite.run(name, nlpNuProject(['create', 'kubernetes', 'aws', '--name', 'itest'], {}, prelude), env);

/** What one call saw: the tool and its first two arguments, then each key variable as "unset" or "set:<value>". */
interface Seen {
  call: string;
  id: string;
  secret: string;
}

/** The tools whose stubs record the environment of each call. */
const WATCHED_TOOLS = ['aws', 'eksctl', 'kubectl'];

/**
 * What every aws, eksctl and kubectl call of the run saw of the two key variables, in call order. It fails the test unless
 * the stubs recorded exactly the calls they logged, one record each, so a call without a record cannot pass as one that saw
 * the keys (and a run that made no call cannot pass as one where every call saw them).
 */
function seenKeys(name: string, run: NuRun): Seen[] {
  const records = (suite.saved(name, 'keys') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const fields = line.split(FIELD_SEPARATOR);
      if (fields.length !== 3) throw new Error(`a stub wrote a malformed record of the environment of a call: ${JSON.stringify(line)}`);
      return fields;
    });
  const calls = run.calls.filter(([tool]) => WATCHED_TOOLS.includes(tool));
  const recorded = records.map(([call]) => call.split(ARGUMENT_SEPARATOR));
  expect(recorded, `the stubs recorded the environment of ${recorded.length} call(s), the run made ${calls.length}: every call needs its record`).toEqual(calls);
  return records.map(([call, id, secret]) => ({ call: call.split(ARGUMENT_SEPARATOR).slice(0, 3).join(' '), id, secret }));
}

/** The calls `create eks` makes to the three tools, in order (the list of issue #577, and the `kubectl patch` between them). */
const CALLS = [
  'aws sts get-caller-identity',
  'eksctl create cluster',
  'eksctl create addon',
  'kubectl patch storageclass',
  'eksctl utils associate-iam-oidc-provider',
  'aws eks describe-cluster',
];

/** What `seenKeys` returns when each of the six calls saw `id` as its access key id and `secret` as its secret key. */
const everyCallSaw = (id: string, secret: string): Seen[] => CALLS.map((call) => ({ call, id, secret }));

const holding = (value: string): string => `set:${value}`;

describe.skipIf(!suite.nu)('scripts/kubernetes.nu: `create eks` gives the AWS keys it was given to the tools it starts (GitHub issue #577)', () => {
  test('1. keys typed at the prompts, none set in the environment: every aws, eksctl and kubectl call sees both typed values', () => {
    const run = createEks('typed', {}, answerPrompts({ Secret: TYPED.secret, 'Access Key ID': TYPED.id }));
    expect(run.status, run.output).toBe(0);
    expect(seenKeys('typed', run)).toEqual(everyCallSaw(holding(TYPED.id), holding(TYPED.secret)));
    expect(run.output).not.toContain(TYPED.secret); // handed to the tools, never printed
  });

  test('2. keys set in the environment are seen unchanged by every call, and nothing is asked', () => {
    const run = createEks('from-env', { AWS_ACCESS_KEY_ID: FROM_ENV.id, AWS_SECRET_ACCESS_KEY: FROM_ENV.secret }, NO_PROMPTS);
    expect(run.status, run.output).toBe(0);
    expect(run.output).not.toContain('PROMPTED');
    expect(seenKeys('from-env', run)).toEqual(everyCallSaw(holding(FROM_ENV.id), holding(FROM_ENV.secret)));
  });

  test.each([
    ['access key id from the environment, secret key typed', { AWS_ACCESS_KEY_ID: FROM_ENV.id }, answerPrompts({ Secret: TYPED.secret }), [FROM_ENV.id, TYPED.secret]],
    ['secret key from the environment, access key id typed', { AWS_SECRET_ACCESS_KEY: FROM_ENV.secret }, answerPrompts({ 'Access Key ID': TYPED.id }), [TYPED.id, FROM_ENV.secret]],
  ])('3. %s: every call sees the pair, the one from the environment unchanged', (label, env, prompts, [id, secret]) => {
    const name = `mixed-${label.replace(/\W+/g, '-')}`;
    const run = createEks(name, env, prompts);
    expect(run.status, run.output).toBe(0);
    expect(seenKeys(name, run)).toEqual(everyCallSaw(holding(id), holding(secret)));
  });

  test.each([
    ['access key id typed, secret key left empty', answerPrompts({ 'Access Key ID': TYPED.id }), 'AWS_SECRET_ACCESS_KEY must not be empty'],
    ['secret key typed, access key id left empty', answerPrompts({ Secret: TYPED.secret }), 'AWS_ACCESS_KEY_ID must not be empty'],
    ['secret key typed with a line break', answerPrompts({ Secret: 'fake-577\nexport INJECTED=1', 'Access Key ID': TYPED.id }), 'AWS_SECRET_ACCESS_KEY must be a single line'],
  ])('4. %s: refused as before, no aws, eksctl or kubectl call is made, so no tool is handed a key, and nothing reaches .env or the output', (label, prompts, message) => {
    const name = `refused-${label.replace(/\W+/g, '-')}`;
    const run = createEks(name, {}, prompts);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(message);
    // A refusal ends the run, so a test cannot look at the environment afterwards. What it can show is that no tool was
    // started that could have been handed a key: not one stub was called.
    expect(run.calls).toEqual([]);
    expect(seenKeys(name, run)).toEqual([]);
    expect(suite.file(name, '.env')?.content ?? '').not.toContain('AWS_');
    for (const value of [TYPED.id, TYPED.secret, 'INJECTED']) expect(run.output).not.toContain(value);
  });

  test.each([
    ['Enter at both prompts', answerPrompts({})],
    ['only blanks typed at both prompts', answerPrompts({ Secret: '  ', 'Access Key ID': ' ' })],
  ])('5. %s: no key was given, so nothing is exported: every call sees both variables unset, not a blank key, and uses the credentials the tool already has', (label, prompts) => {
    const name = `no-key-${label.replace(/\W+/g, '-')}`;
    const run = createEks(name, {}, prompts);
    expect(run.status, run.output).toBe(0);
    expect(seenKeys(name, run)).toEqual(everyCallSaw('unset', 'unset'));
  });

  test('5c. both variables set but empty in the environment: every call sees them as they were (set, empty) and nothing is asked', () => {
    const run = createEks('empty-in-env', { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '' }, NO_PROMPTS);
    expect(run.status, run.output).toBe(0);
    expect(seenKeys('empty-in-env', run)).toEqual(everyCallSaw('set:', 'set:'));
  });
});
