/**
 * Unit Test: the other places in scripts/ that write a credential to .env (GitHub issue #553, found in the review of #548;
 * the writes of `create eks` and `create upcloud` are in kubernetes-nu-credential-files.test.ts): `main get anthropic`,
 * `main get openai` and `main get github` (scripts/anthropic.nu, openai.nu and github.nu: `./nlp.nu setup` runs all three
 * before it builds the cluster) and the AWS branch of `main get creds` (scripts/common.nu).
 *
 * Each appended `export KEY=value` to .env with the process umask, so under the usual 022 a live API key or token sat in a
 * world-readable file, for as long as `./nlp.nu setup` takes to build the cluster (until `main apply nlp-ms` replaced the
 * file) and for good after a run that failed in between. `main get creds aws` also wrote the access key id to .env before
 * it had asked for the secret key, so a run that failed there left a half-filled .env.
 *
 * Now each goes through `dotenv-set` (scripts/common.nu): the file is always a new regular file of mode 0600, created empty
 * and set to 0600 before a secret is written, and the line for a key is replaced, not repeated. `main get creds aws` reads
 * and checks all three values first (each must be non-empty and a single line) and writes nothing if one is unusable. A
 * variable that is not set (or empty) still writes nothing, so no .env is created for it.
 *
 * The last test is a guard for what these tests cannot list: no script appends a variable whose name says it is a key, token,
 * secret or password to .env with `save --append` (which writes with the process umask). The values that are not credentials
 * (KUBECONFIG, PROJECT_ID, RESOURCE_GROUP, OIDC_PROVIDER, AZURE_TENANT, PROVIDER, INGRESS_IP, INGRESS_HOST) are still appended.
 *
 * The real nlp.nu and scripts run in nushell (see _helpers/nu-suite.ts), copied byte for byte into a sandbox project root;
 * `main get creds aws` runs from a small entry script that discards its result, which holds the secret key. Every key is a
 * made-up fixture. A real `input` needs a terminal, so the tests of values typed at its prompts shadow it (`answerPrompts`);
 * without a shadow it fails, which the tests of a missing value use.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { answerPrompts, nlpNuProject } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const REPO_ROOT = path.join(__dirname, '../../..');
const suite = nuSuite('nu-env-credential-writers');

/** The three commands that copy a key or token from the environment into .env, with the variable each reads. */
const WRITERS = [
  { command: 'anthropic', variable: 'ANTHROPIC_API_KEY', value: 'fake-anthropic-key-553/aaaa1111' },
  { command: 'openai', variable: 'OPENAI_API_KEY', value: 'fake-openai-key-553/bbbb2222' },
  { command: 'github', variable: 'GITHUB_TOKEN', value: 'fake-github-token-553/cccc3333' },
];

/** `./nlp.nu get <command>`, with `.env` pre-seeded with `existing` (none when undefined). */
const getToken = (name: string, command: string, env: Record<string, string>, existing?: string) =>
  suite.run(name, nlpNuProject(['get', command], { files: existing === undefined ? undefined : { '.env': existing } }), env);

describe.skipIf(!suite.nu).each(WRITERS)('scripts/*.nu: `main get $command` stores $variable in .env privately (GitHub issue #553)', ({ command, variable, value }) => {
  test('1. the variable is set: .env is exactly its one line, mode 0600 under umask 022', () => {
    const run = getToken(`${command}-set`, command, { [variable]: value });
    expect(run.status).toBe(0);
    expect(suite.file(`${command}-set`, '.env')).toEqual({ content: `export ${variable}=${value}\n`, mode: '600' });
  });

  test('2. an existing world-readable .env is tightened to 0600, its other lines stay and a second run keeps one line for the key', () => {
    const name = `${command}-existing`;
    expect(getToken(name, command, { [variable]: 'fake-old-value' }, 'export OTHER=keep-me\n').status).toBe(0);
    expect(getToken(name, command, { [variable]: value }).status).toBe(0);
    expect(suite.file(name, '.env')).toEqual({ content: `export OTHER=keep-me\nexport ${variable}=${value}\n`, mode: '600' });
  });

  test.each(['not set', 'empty'])('3. the variable is %s: nothing is written, so there is no .env', (label) => {
    const name = `${command}-${label.replace(/\W+/g, '-')}`;
    const run = getToken(name, command, label === 'empty' ? { [variable]: '' } : {});
    expect(run.status).toBe(0);
    expect(suite.file(name, '.env')).toBeUndefined();
  });

  test('4. an existing .env is left alone when the variable is not set', () => {
    const name = `${command}-untouched`;
    expect(getToken(name, command, {}, 'export OTHER=keep-me\n').status).toBe(0);
    expect(suite.file(name, '.env')).toEqual({ content: 'export OTHER=keep-me\n', mode: '644' });
  });
});

const ACCESS_KEY_ID = 'AKIAFAKEFIXTURE553X';
const SECRET_ACCESS_KEY = 'fake-aws-secret-553/aaaa1111bbbb2222';
const ACCOUNT_ID = '123456789012';
const AWS = { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY, AWS_ACCOUNT_ID: ACCOUNT_ID };

/**
 * `main get creds aws` (its result, which holds the secret key, is discarded), with `.env` pre-seeded with `existing` (none
 * when undefined) and `prelude` (see `answerPrompts`) in front of the script.
 */
const getAwsCreds = (name: string, env: Record<string, string>, existing?: string, prelude = '') =>
  suite.run(
    name,
    { scripts: ['common.nu'], entryName: 'run.nu', entry: `${prelude}source scripts/common.nu\n\nmain get creds aws | ignore\n`, umask: '022', files: existing === undefined ? undefined : { '.env': existing } },
    env
  );

describe.skipIf(!suite.nu)('scripts/common.nu: `main get creds aws` stores the AWS credentials in .env privately (GitHub issue #553)', () => {
  test('1. all three values set: .env is mode 0600 and holds each line once', () => {
    const run = getAwsCreds('modes', AWS);
    expect(run.status).toBe(0);
    expect(suite.file('modes', '.env')).toEqual({
      content: `export AWS_ACCESS_KEY_ID=${ACCESS_KEY_ID}\nexport AWS_SECRET_ACCESS_KEY=${SECRET_ACCESS_KEY}\nexport AWS_ACCOUNT_ID=${ACCOUNT_ID}\n`,
      mode: '600',
    });
  });

  test('2. an existing world-readable .env is tightened to 0600, its other lines stay and an old key line is replaced where it was', () => {
    const run = getAwsCreds('existing-env', AWS, 'export OTHER=keep-me\nexport AWS_ACCOUNT_ID=000000000000\nexport LAST=1\n');
    expect(run.status).toBe(0);
    const env = suite.file('existing-env', '.env');
    expect(env?.mode).toBe('600');
    expect(env?.content).toBe(`export OTHER=keep-me\nexport AWS_ACCOUNT_ID=${ACCOUNT_ID}\nexport LAST=1\nexport AWS_ACCESS_KEY_ID=${ACCESS_KEY_ID}\nexport AWS_SECRET_ACCESS_KEY=${SECRET_ACCESS_KEY}\n`);
  });

  test.each([
    ['secret key missing', { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID, AWS_ACCOUNT_ID: ACCOUNT_ID }],
    ['account id missing', { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY }],
    ['access key id empty', { ...AWS, AWS_ACCESS_KEY_ID: '' }],
    ['account id empty', { ...AWS, AWS_ACCOUNT_ID: '' }],
    ['secret key holds a line break', { ...AWS, AWS_SECRET_ACCESS_KEY: 'fake-553\nexport INJECTED=1' }],
  ])('3. %s: it fails before it writes anything, so there is no .env, and prints no value', (label, env) => {
    const name = `invalid-${label.replace(/\W+/g, '-')}`;
    const run = getAwsCreds(name, env);
    expect(run.status).not.toBe(0);
    expect(suite.file(name, '.env')).toBeUndefined();
    expect(run.output).not.toContain(ACCESS_KEY_ID);
    expect(run.output).not.toContain(SECRET_ACCESS_KEY);
    expect(run.output).not.toContain('INJECTED');
  });

  test('4. a failure leaves an existing .env exactly as it was, at the mode it had', () => {
    const existing = 'export OTHER=keep-me\n';
    const run = getAwsCreds('failure-keeps-env', { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID }, existing);
    expect(run.status).not.toBe(0);
    expect(suite.file('failure-keeps-env', '.env')).toEqual({ content: existing, mode: '644' });
  });

  test('5. values typed at the prompts, not set in the environment, are stored like values from the environment: .env mode 0600, one line each', () => {
    const typed = answerPrompts({ Secret: 'fake-secret-typed-553', Account: '210987654321', 'Access Key ID': 'AKIATYPEDFIXTURE553' });
    const run = getAwsCreds('typed', {}, undefined, typed);
    expect(run.status).toBe(0);
    expect(suite.file('typed', '.env')).toEqual({
      content: 'export AWS_ACCESS_KEY_ID=AKIATYPEDFIXTURE553\nexport AWS_SECRET_ACCESS_KEY=fake-secret-typed-553\nexport AWS_ACCOUNT_ID=210987654321\n',
      mode: '600',
    });
  });

  test('6. an empty answer at a prompt is refused like an empty variable, and nothing is written', () => {
    const run = getAwsCreds('typed-empty', {}, undefined, answerPrompts({}));
    expect(run.status).not.toBe(0);
    expect(suite.file('typed-empty', '.env')).toBeUndefined();
  });
});

describe('scripts/*.nu: no credential is appended to .env with `save --append` (GitHub issue #553)', () => {
  test('1. a `save --append .env` is never the end of an `export <name>=` line whose name holds KEY, TOKEN, SECRET or PASSWORD', () => {
    const files = [...fs.readdirSync(path.join(REPO_ROOT, 'scripts')).map((name) => `scripts/${name}`), 'nlp.nu'].filter((file) => file.endsWith('.nu'));
    const offenders: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(path.join(REPO_ROOT, file), 'utf-8').split('\n');
      lines.forEach((line, i) => {
        // The statement is the export line, which the `save` may be on the next line of, and the line after that.
        const statement = lines.slice(Math.max(0, i - 2), i + 1).join(' ');
        if (/save\s+--append\s+\.env/.test(line) && /export\s+\w*(KEY|TOKEN|SECRET|PASSWORD)\w*=/i.test(statement)) offenders.push(`${file}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
