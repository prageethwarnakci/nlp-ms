/**
 * Unit tests: named callers (OpenSpec change add-per-caller-authentication, capability caller-authentication, design D11).
 *
 * NLP_MS_CALLERS_FILE switches per-caller mode on. The file and the shared token settings are read once, at startup, and every
 * broken rule stops the server, with a message that names the entry and the rule and never a hash or a token.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CALLERS_FILE_CHECK_INTERVAL_MS,
  CallerConfigError,
  loadCallerAuth,
  startCallersFileWatch,
} from '../../../src/interfaces/callers';
import type { Logger } from '../../../src/core/error-handling';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const SHARED = 'shared-token-value-for-unit-tests';
const ALICE = randomBytes(32).toString('hex');
const ALICE_NEW = randomBytes(32).toString('hex');
const BOB = randomBytes(32).toString('hex');

const alice = { id: 'alice', tokenSha256: [sha256(ALICE)], roles: ['override-approver'] };
const bob = { id: 'bob', tokenSha256: [sha256(BOB)], roles: [] };

let dir: string;
let fileNumber = 0;

beforeAll(() => {
  mkdirSync('./tmp', { recursive: true });
  dir = mkdtempSync('./tmp/callers-test-');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fileWith(content: unknown): string {
  const path = join(dir, `callers-${(fileNumber += 1)}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

function envFor(content: unknown, more: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { NLP_MS_CALLERS_FILE: fileWith(content), NLP_MS_AUTH_TOKEN: SHARED, ...more };
}

function load(content: unknown, more: Record<string, string> = {}) {
  const auth = loadCallerAuth(envFor(content, more));
  if (!auth) throw new Error('expected per-caller mode');
  return auth;
}

/** The message of the CallerConfigError that loading `env` throws. */
function refusal(env: NodeJS.ProcessEnv): string {
  try {
    loadCallerAuth(env);
  } catch (error) {
    expect(error).toBeInstanceOf(CallerConfigError);
    return (error as Error).message;
  }
  throw new Error('expected the configuration to be refused');
}

/** No hash (64 hex characters) and none of the tokens used here. */
function expectNoSecret(text: string): void {
  expect(text).not.toMatch(/[0-9a-fA-F]{64}/);
  for (const token of [SHARED, ALICE, ALICE_NEW, BOB]) expect(text).not.toContain(token);
}

describe('without NLP_MS_CALLERS_FILE', () => {
  test('there is no per-caller mode', () => {
    expect(loadCallerAuth({ NLP_MS_AUTH_TOKEN: SHARED })).toBeUndefined();
    expect(loadCallerAuth({})).toBeUndefined();
  });

  test.each(['NLP_MS_SHARED_TOKEN_ENABLED', 'NLP_MS_SHARED_TOKEN_ROLES'])('%s is a start-up error, also when empty', (name) => {
    for (const value of ['false', '']) {
      const message = refusal({ NLP_MS_AUTH_TOKEN: SHARED, [name]: value });
      expect(message).toContain(name);
      expect(message).toContain('NLP_MS_CALLERS_FILE');
    }
  });
});

describe('the start-up refusals', () => {
  test('NLP_MS_CALLERS_FILE set and empty', () => {
    expect(refusal({ NLP_MS_CALLERS_FILE: '', NLP_MS_AUTH_TOKEN: SHARED })).toContain('set but empty');
  });

  interface NoTokenRow {
    name: string;
    env: Record<string, string>;
  }

  test.each<NoTokenRow>([
    { name: 'unset', env: {} },
    { name: 'empty', env: { NLP_MS_AUTH_TOKEN: '' } },
    { name: 'unset with authentication switched off', env: { NLP_MS_AUTH_DISABLED: 'true' } },
    { name: 'empty with authentication switched off', env: { NLP_MS_AUTH_TOKEN: '', NLP_MS_AUTH_DISABLED: 'true' } },
  ])('a valid file and the shared token $name', ({ env }) => {
    const message = refusal({ NLP_MS_CALLERS_FILE: fileWith({ callers: [alice] }), ...env });
    expect(message).toContain('NLP_MS_AUTH_TOKEN');
    expectNoSecret(message);
  });

  test('a file that cannot be read', () => {
    const message = refusal({ NLP_MS_CALLERS_FILE: join(dir, 'no-such-file.json'), NLP_MS_AUTH_TOKEN: SHARED });
    expect(message).toContain('cannot be read');
    expect(message).toContain('ENOENT');
  });

  test('a directory in place of the file', () => {
    expect(refusal({ NLP_MS_CALLERS_FILE: dir, NLP_MS_AUTH_TOKEN: SHARED })).toContain('cannot be read');
  });

  // Node's own parse error quotes the text around the fault, which here would be a hash.
  test('a file that is not JSON, without quoting any of it', () => {
    const message = refusal(envFor(`{"callers": [{"id": "alice", "tokenSha256": ["${sha256(ALICE)}" ]`));
    expect(message).toContain('is not valid JSON');
    expectNoSecret(message);
    expect(message).not.toContain(sha256(ALICE).slice(0, 8));
  });

  interface RuleRow {
    rule: string;
    file: unknown;
    says: string;
    entry?: string;
  }

  const entry = (changes: Record<string, unknown>): unknown => ({ callers: [{ ...alice, ...changes }] });

  test.each<RuleRow>([
    { rule: 'the file is a list', file: [alice], says: 'must be a JSON object' },
    { rule: 'the file is null', file: 'null', says: 'must be a JSON object' },
    { rule: 'an unknown top-level key', file: { callers: [alice], extra: 1 }, says: 'unknown key' },
    { rule: 'no callers key', file: {}, says: '"callers" must be a list' },
    { rule: 'callers is not a list', file: { callers: alice }, says: '"callers" must be a list' },
    { rule: 'no caller', file: { callers: [] }, says: 'at least one caller' },
    { rule: 'an entry that is not an object', file: { callers: [alice, 'bob'] }, says: 'must be an object', entry: 'callers[1]' },
    { rule: 'an unknown key in an entry', file: entry({ role: 'proxy-writer' }), says: 'unknown key', entry: 'callers[0]' },
    { rule: 'no id', file: entry({ id: undefined }), says: '"id"', entry: 'callers[0]' },
    { rule: 'an id with a capital', file: entry({ id: 'Alice' }), says: '"id"', entry: 'callers[0]' },
    { rule: 'an id that is too long', file: entry({ id: 'a'.repeat(64) }), says: '"id"', entry: 'callers[0]' },
    { rule: 'a repeated id', file: { callers: [alice, { ...bob, id: 'alice' }] }, says: 'repeated', entry: 'callers[1] (id "alice")' },
    { rule: 'the id shared-token', file: entry({ id: 'shared-token' }), says: 'reserved', entry: 'callers[0]' },
    { rule: 'the id anonymous', file: entry({ id: 'anonymous' }), says: 'reserved', entry: 'callers[0]' },
    { rule: 'no tokenSha256', file: entry({ tokenSha256: undefined }), says: 'tokenSha256', entry: 'callers[0] (id "alice")' },
    { rule: 'tokenSha256 that is not a list', file: entry({ tokenSha256: sha256(ALICE) }), says: 'tokenSha256', entry: 'callers[0]' },
    { rule: 'an empty tokenSha256 list', file: entry({ tokenSha256: [] }), says: 'tokenSha256', entry: 'callers[0]' },
    { rule: 'a hash that is too short', file: entry({ tokenSha256: [sha256(ALICE).slice(1)] }), says: '64 hexadecimal', entry: 'tokenSha256[0]' },
    { rule: 'a token in place of its hash', file: entry({ tokenSha256: [sha256(ALICE), BOB.slice(0, 40)] }), says: '64 hexadecimal', entry: 'tokenSha256[1]' },
    { rule: 'a hash of two callers', file: { callers: [alice, { ...bob, tokenSha256: alice.tokenSha256 }] }, says: 'another caller', entry: 'callers[1] (id "bob")' },
    { rule: 'the same hash in capitals for two callers', file: { callers: [alice, { ...bob, tokenSha256: [sha256(ALICE).toUpperCase()] }] }, says: 'another caller', entry: 'callers[1]' },
    { rule: 'the hash of the shared token', file: entry({ tokenSha256: [sha256(SHARED)] }), says: 'NLP_MS_AUTH_TOKEN', entry: 'callers[0]' },
    { rule: 'the hash of the empty string', file: entry({ tokenSha256: [sha256('')] }), says: 'empty string', entry: 'callers[0]' },
    { rule: 'a misspelled role', file: entry({ roles: ['override_approver'] }), says: 'override-approver, knowledge-writer, proxy-writer', entry: 'callers[0] (id "alice")' },
    { rule: 'roles that is not a list', file: entry({ roles: 'proxy-writer' }), says: 'roles', entry: 'callers[0]' },
  ])('$rule', ({ file, says, entry: named }) => {
    const message = refusal(envFor(file));
    expect(message).toContain(says);
    if (named) expect(message).toContain(named);
    expectNoSecret(message);
  });

  test('a value that breaks a rule is not repeated: it could be a token put in the wrong place', () => {
    for (const file of [entry({ roles: [BOB] }), entry({ id: ALICE }), entry({ [BOB]: 1 })]) {
      expectNoSecret(refusal(envFor(file)));
    }
  });

  interface SettingRow {
    name: string;
    value: string;
  }

  test.each<SettingRow>([
    { name: 'NLP_MS_SHARED_TOKEN_ENABLED', value: '' },
    { name: 'NLP_MS_SHARED_TOKEN_ENABLED', value: 'False' },
    { name: 'NLP_MS_SHARED_TOKEN_ENABLED', value: 'no' },
    { name: 'NLP_MS_SHARED_TOKEN_ENABLED', value: ALICE },
    { name: 'NLP_MS_SHARED_TOKEN_ROLES', value: 'admin' },
    { name: 'NLP_MS_SHARED_TOKEN_ROLES', value: `proxy-writer,${ALICE}` },
  ])('$name with a value it cannot read ($value)', ({ name, value }) => {
    const message = refusal(envFor({ callers: [alice] }, { [name]: value }));
    expect(message).toContain(name);
    expectNoSecret(message);
  });
});

describe('matching a token', () => {
  test('a named token is its caller, with its roles', () => {
    const auth = load({ callers: [alice, bob] });
    expect(auth.identify(ALICE)).toEqual({ userId: 'alice', groups: [], source: 'token', roles: ['override-approver'] });
    expect(auth.identify(BOB)).toEqual({ userId: 'bob', groups: [], source: 'token', roles: [] });
  });

  test('an unknown token, a hash in place of a token and the empty string are nobody', () => {
    const auth = load({ callers: [alice] });
    for (const token of ['unknown', sha256(ALICE), '', `${ALICE} `]) expect(auth.identify(token)).toBeUndefined();
  });

  test('two hashes of one caller serve both tokens, for a rotation', () => {
    const auth = load({ callers: [{ ...alice, tokenSha256: [sha256(ALICE), sha256(ALICE_NEW).toUpperCase()] }] });
    expect(auth.identify(ALICE)?.userId).toBe('alice');
    expect(auth.identify(ALICE_NEW)?.userId).toBe('alice');
  });

  test('a caller with no "roles" key has no role', () => {
    const auth = load({ callers: [{ id: 'carol', tokenSha256: [sha256(BOB)] }] });
    expect(auth.identify(BOB)?.roles).toEqual([]);
  });

  test('a request cannot change the roles the next one gets', () => {
    const auth = load({ callers: [alice] });
    (auth.identify(ALICE)!.roles as string[]).push('proxy-writer');
    expect(auth.identify(ALICE)?.roles).toEqual(['override-approver']);
  });

  test('the shared token is the caller shared-token, with no role by default', () => {
    const auth = load({ callers: [alice] });
    expect(auth.identify(SHARED)).toEqual({ userId: 'shared-token', groups: [], source: 'token', roles: [] });
  });

  test('the shared token has the roles the setting names', () => {
    const auth = load({ callers: [alice] }, { NLP_MS_SHARED_TOKEN_ROLES: ' proxy-writer, knowledge-writer,,proxy-writer ', NLP_MS_SHARED_TOKEN_ENABLED: 'true' });
    expect(auth.identify(SHARED)?.roles).toEqual(['proxy-writer', 'knowledge-writer']);
  });

  test('the shared token switched off is nobody, and named tokens still work', () => {
    const auth = load({ callers: [alice] }, { NLP_MS_SHARED_TOKEN_ENABLED: 'false' });
    expect(auth.identify(SHARED)).toBeUndefined();
    expect(auth.identify(ALICE)?.userId).toBe('alice');
  });
});

describe('what the server says about the file', () => {
  test('the summary has the count and a short digest of the file, which changes with it, and no hash', () => {
    const one = load({ callers: [alice] }).summary();
    const two = load({ callers: [alice, bob] }, { NLP_MS_SHARED_TOKEN_ROLES: 'proxy-writer' }).summary();
    expect(one).toMatchObject({ callers: 1, sharedTokenEnabled: true, sharedTokenRoles: [] });
    expect(two).toMatchObject({ callers: 2, sharedTokenRoles: ['proxy-writer'] });
    expect(one.fileDigest).toMatch(/^[0-9a-f]{12}$/);
    expect(one.fileDigest).not.toBe(two.fileDigest);
    expectNoSecret(JSON.stringify([one, two]));
  });
});

describe('a callers file changed on disk', () => {
  const warn = vi.fn();
  const logger = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn(), fatal: vi.fn() } as unknown as Logger;
  let timer: NodeJS.Timeout | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    warn.mockClear();
  });

  afterEach(() => {
    clearInterval(timer);
    vi.useRealTimers();
  });

  function watched() {
    const env = envFor({ callers: [alice, bob] });
    const auth = loadCallerAuth(env)!;
    timer = startCallersFileWatch(auth, logger);
    return { auth, path: env.NLP_MS_CALLERS_FILE! };
  }

  test('is checked at least once a minute, and an unchanged file says nothing', () => {
    watched();
    expect(CALLERS_FILE_CHECK_INTERVAL_MS).toBeLessThanOrEqual(60_000);
    vi.advanceTimersByTime(5 * CALLERS_FILE_CHECK_INTERVAL_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  test('keeps the loaded callers and warns that a restart is needed', () => {
    const { auth, path } = watched();
    writeFileSync(path, JSON.stringify({ callers: [bob] }));
    vi.advanceTimersByTime(CALLERS_FILE_CHECK_INTERVAL_MS);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('restart');
    expect(warn.mock.calls[0][1]).not.toHaveProperty('invalid');
    expect(auth.identify(ALICE)?.userId).toBe('alice');
    expectNoSecret(JSON.stringify(warn.mock.calls));

    // Still different at the next check: said again. Put back: silent.
    vi.advanceTimersByTime(CALLERS_FILE_CHECK_INTERVAL_MS);
    expect(warn).toHaveBeenCalledTimes(2);
    writeFileSync(path, JSON.stringify({ callers: [alice, bob] }));
    vi.advanceTimersByTime(CALLERS_FILE_CHECK_INTERVAL_MS);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test.each([
    { broken: 'a misspelled role', content: JSON.stringify({ callers: [{ ...bob, roles: ['writer'] }] }), says: 'callers[0] (id "bob")' },
    { broken: 'half a file', content: `{"callers": [{"id": "alice", "tokenSha256": ["${sha256(ALICE)}"`, says: 'not valid JSON' },
  ])('names the broken rule when the new content is not valid: $broken', ({ content, says }) => {
    const { auth, path } = watched();
    writeFileSync(path, content);
    vi.advanceTimersByTime(CALLERS_FILE_CHECK_INTERVAL_MS);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][1].invalid)).toContain(says);
    expect(auth.identify(BOB)?.userId).toBe('bob');
    expectNoSecret(JSON.stringify(warn.mock.calls));
  });

  test('says so when the file has gone', () => {
    const { path } = watched();
    rmSync(path);
    vi.advanceTimersByTime(CALLERS_FILE_CHECK_INTERVAL_MS);
    expect(String(warn.mock.calls[0][1].invalid)).toContain('cannot be read');
  });
});
