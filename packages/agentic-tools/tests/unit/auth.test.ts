/**
 * Unit tests for the plugin's authentication (GitHub #619, OpenSpec change authenticate-plugin-execute-calls).
 *
 * Covers `loadAuthConfig` (design D3, D5 route 3), `authenticate` (D2) and the worker allowlist (D1).
 *
 * Tokens are built at run time and never printed: an assertion that a secret is absent is written as
 * `expect(text.includes(secret)).toBe(false)`, so a failure shows `true` and `false`, not the secret.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as nodeCrypto from 'node:crypto';

// Wrap timingSafeEqual in a spy that still calls the real function, to prove how authenticate() compares.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

import {
  AuthConfigError,
  WORKER_TOOLS,
  authenticate,
  isCollectionPermitted,
  isToolPermitted,
  loadAuthConfig,
} from '../../src/auth';
import { TOOLS } from '../../src/tools';

const SERVER_VAR = 'AGENTIC_TOOLS_SERVER_TOKEN';
const WORKER_VAR = 'AGENTIC_TOOLS_WORKER_TOKEN';
const DISABLE_VAR = 'AGENTIC_TOOLS_AUTH_DISABLED';

/** 64 random hex characters, the shape `openssl rand -hex 32` gives. */
const newToken = (): string => randomBytes(32).toString('hex');

/** A same-length token that differs from `token` in exactly one character (the last one). */
function oneCharOff(token: string): string {
  const last = token.charAt(token.length - 1);
  return token.slice(0, -1) + (last === 'a' ? 'b' : 'a');
}

/** Whether `text` holds `secret`; written so that a failing assertion never prints the secret. */
const holds = (text: string, secret: string): boolean => text.includes(secret);

function validEnv(): { env: NodeJS.ProcessEnv; server: string; worker: string } {
  const server = newToken();
  const worker = newToken();
  return { env: { [SERVER_VAR]: server, [WORKER_VAR]: worker }, server, worker };
}

/** What a failed loadAuthConfig throws, or fails the test when it does not throw. */
function loadError(env: NodeJS.ProcessEnv): AuthConfigError {
  try {
    loadAuthConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(AuthConfigError);
    return error as AuthConfigError;
  }
  throw new Error('loadAuthConfig did not throw');
}

let consoleCalls: string[];

beforeEach(() => {
  consoleCalls = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push(args.map((a) => String(a)).join(' '));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('loadAuthConfig', () => {
  describe('both tokens valid and different', () => {
    it('enforces authentication', () => {
      const { env } = validEnv();
      expect(loadAuthConfig(env)).toMatchObject({ mode: 'enforced' });
    });

    it('does not keep either token in the config object it returns', () => {
      const { env, server, worker } = validEnv();
      const serialized = JSON.stringify(loadAuthConfig(env)) + String(Object.values(loadAuthConfig(env)));
      expect(holds(serialized, server)).toBe(false);
      expect(holds(serialized, worker)).toBe(false);
    });

    it('accepts a token of exactly 32 characters', () => {
      const env = { [SERVER_VAR]: randomBytes(16).toString('hex'), [WORKER_VAR]: randomBytes(16).toString('hex') };
      expect(env[SERVER_VAR]).toHaveLength(32);
      expect(loadAuthConfig(env)).toMatchObject({ mode: 'enforced' });
    });

    it('accepts every visible ASCII character, 0x21 to 0x7E', () => {
      let visible = '';
      for (let code = 0x21; code <= 0x7e; code++) visible += String.fromCharCode(code);
      const env = { [SERVER_VAR]: visible, [WORKER_VAR]: visible.split('').reverse().join('') };
      expect(visible.length).toBeGreaterThanOrEqual(32);
      expect(loadAuthConfig(env)).toMatchObject({ mode: 'enforced' });
    });

    it('trims a trailing newline, and authenticates the same token without it', () => {
      const { server, worker } = validEnv();
      const withNewline = loadAuthConfig({ [SERVER_VAR]: `${server}\n`, [WORKER_VAR]: `${worker}\r\n` });
      expect(authenticate(withNewline, `Bearer ${server}`)).toEqual({ ok: true, callerClass: 'server' });
      expect(authenticate(withNewline, `Bearer ${worker}`)).toEqual({ ok: true, callerClass: 'worker' });
      // A presented header is trimmed too, so surrounding whitespace is never part of the compared token.
      expect(authenticate(withNewline, `Bearer ${server}\n`).ok).toBe(true);
    });

    it('trims surrounding spaces and tabs too', () => {
      const { server, worker } = validEnv();
      const config = loadAuthConfig({ [SERVER_VAR]: `  ${server}\t`, [WORKER_VAR]: ` ${worker} ` });
      expect(authenticate(config, `Bearer ${server}`)).toEqual({ ok: true, callerClass: 'server' });
      expect(authenticate(config, `Bearer ${worker}`)).toEqual({ ok: true, callerClass: 'worker' });
    });

    it('writes nothing to the console', () => {
      loadAuthConfig(validEnv().env);
      expect(consoleCalls).toEqual([]);
    });
  });

  describe('refused configurations', () => {
    it('refuses a missing server token, naming both variables', () => {
      const { worker } = validEnv();
      const error = loadError({ [WORKER_VAR]: worker });
      expect(error.message).toContain(SERVER_VAR);
      expect(error.message).toContain(WORKER_VAR);
      expect(holds(error.message, worker)).toBe(false);
    });

    it('refuses a missing worker token, naming both variables', () => {
      const { server } = validEnv();
      const error = loadError({ [SERVER_VAR]: server });
      expect(error.message).toContain(SERVER_VAR);
      expect(error.message).toContain(WORKER_VAR);
      expect(holds(error.message, server)).toBe(false);
    });

    it('refuses both tokens missing, and says the opt-out exists', () => {
      const error = loadError({});
      expect(error.message).toContain(SERVER_VAR);
      expect(error.message).toContain(WORKER_VAR);
      expect(error.message).toContain(DISABLE_VAR);
    });

    it('refuses an empty token', () => {
      const { worker } = validEnv();
      const error = loadError({ [SERVER_VAR]: '', [WORKER_VAR]: worker });
      expect(error.message).toContain(SERVER_VAR);
      expect(holds(error.message, worker)).toBe(false);
    });

    it('refuses a whitespace-only token', () => {
      const { worker } = validEnv();
      const error = loadError({ [SERVER_VAR]: '   \n\t ', [WORKER_VAR]: worker });
      expect(error.message).toContain(SERVER_VAR);
    });

    it('refuses two equal tokens, and an equal pair that differs only by surrounding whitespace', () => {
      const same = newToken();
      const equal = loadError({ [SERVER_VAR]: same, [WORKER_VAR]: same });
      expect(equal.message).toContain(SERVER_VAR);
      expect(equal.message).toContain(WORKER_VAR);
      expect(holds(equal.message, same)).toBe(false);

      const paddedEqual = loadError({ [SERVER_VAR]: same, [WORKER_VAR]: `${same}\n` });
      expect(paddedEqual.message).toContain(WORKER_VAR);
      expect(holds(paddedEqual.message, same)).toBe(false);
    });

    it('refuses a token of 31 characters and accepts one of 32', () => {
      const { worker } = validEnv();
      const thirtyOne = randomBytes(16).toString('hex').slice(0, 31);
      expect(thirtyOne).toHaveLength(31);
      const error = loadError({ [SERVER_VAR]: thirtyOne, [WORKER_VAR]: worker });
      expect(error.message).toContain(SERVER_VAR);
      expect(holds(error.message, thirtyOne)).toBe(false);

      const thirtyTwo = randomBytes(16).toString('hex');
      expect(loadAuthConfig({ [SERVER_VAR]: thirtyTwo, [WORKER_VAR]: worker })).toMatchObject({ mode: 'enforced' });
    });

    it('counts the length after trimming', () => {
      const { worker } = validEnv();
      const thirtyOne = randomBytes(16).toString('hex').slice(0, 31);
      // 31 characters plus a newline is 32 raw characters, but the token is the trimmed one.
      expect(() => loadAuthConfig({ [SERVER_VAR]: `${thirtyOne}\n`, [WORKER_VAR]: worker })).toThrow(AuthConfigError);
    });

    describe.each([
      ['an inner space', ' '],
      ['an inner control character', '\u0007'],
      ['an inner newline', '\n'],
      ['an inner NUL', '\u0000'],
      ['a non-ASCII character', 'é'],
      ['a DEL character', '\u007f'],
    ])('a token with %s', (_label, bad) => {
      // A 12-character marker that no fixed diagnostic can contain by chance.
      const marker = randomBytes(6).toString('hex');
      const make = (): string => `${'A'.repeat(20)}${marker}${bad}${'B'.repeat(20)}`;

      it.each([
        ['server', SERVER_VAR],
        ['worker', WORKER_VAR],
      ])('as the %s token is refused, naming the variable and copying no part of the value', (which, variable) => {
        const value = make();
        const other = newToken();
        const env = which === 'server' ? { [SERVER_VAR]: value, [WORKER_VAR]: other } : { [SERVER_VAR]: other, [WORKER_VAR]: value };

        const error = loadError(env);
        expect(marker).toHaveLength(12);
        expect(error.message).toContain(variable);
        expect(holds(error.message, marker)).toBe(false);
        expect(holds(error.message, value)).toBe(false);
        expect(holds(String(error.stack ?? ''), marker)).toBe(false);
        expect(holds(JSON.stringify(error), marker)).toBe(false);
        expect(holds(consoleCalls.join('\n'), marker)).toBe(false);
        expect(consoleCalls).toEqual([]);
      });
    });

    it('refuses a token that is invalid in both variables, still without copying either value', () => {
      const marker = randomBytes(6).toString('hex');
      const a = `${'A'.repeat(20)}${marker} ${'B'.repeat(20)}`;
      const b = `${'C'.repeat(20)}${marker}é${'D'.repeat(20)}`;
      const error = loadError({ [SERVER_VAR]: a, [WORKER_VAR]: b });
      expect(holds(error.message, marker)).toBe(false);
      expect(error.message).toContain(SERVER_VAR);
      expect(error.message).toContain(WORKER_VAR);
    });

    it('is built from fixed text: the same error text whatever the invalid value is', () => {
      const other = newToken();
      const first = loadError({ [SERVER_VAR]: `${'A'.repeat(20)}x y${'B'.repeat(20)}`, [WORKER_VAR]: other });
      const second = loadError({ [SERVER_VAR]: `${'Q'.repeat(25)}é${'R'.repeat(25)}`, [WORKER_VAR]: other });
      expect(first.message).toBe(second.message);
    });

    it('treats any opt-out value other than exactly "true" as not set, so a missing token still refuses to start', () => {
      const { server } = validEnv();
      for (const notTrue of ['', 'false', 'TRUE', 'True', '1', 'yes', ' true', 'true ']) {
        expect(() => loadAuthConfig({ [SERVER_VAR]: server, [DISABLE_VAR]: notTrue })).toThrow(AuthConfigError);
      }
    });
  });

  describe('the opt-out', () => {
    it('runs open with the opt-out alone', () => {
      expect(loadAuthConfig({ [DISABLE_VAR]: 'true' })).toMatchObject({ mode: 'disabled' });
    });

    it('runs open with the opt-out and tokens set, and holds no token', () => {
      const { env, server, worker } = validEnv();
      const config = loadAuthConfig({ ...env, [DISABLE_VAR]: 'true' });
      expect(config).toMatchObject({ mode: 'disabled' });
      const serialized = JSON.stringify(config) + String(Object.values(config));
      expect(holds(serialized, server)).toBe(false);
      expect(holds(serialized, worker)).toBe(false);
    });

    it('runs open with the opt-out and a token that would be refused', () => {
      expect(loadAuthConfig({ [DISABLE_VAR]: 'true', [SERVER_VAR]: 'short' })).toMatchObject({ mode: 'disabled' });
    });
  });

  it('reads process.env when no env is passed', () => {
    const { env, server } = validEnv();
    const saved = { s: process.env[SERVER_VAR], w: process.env[WORKER_VAR], d: process.env[DISABLE_VAR] };
    try {
      process.env[SERVER_VAR] = env[SERVER_VAR];
      process.env[WORKER_VAR] = env[WORKER_VAR];
      delete process.env[DISABLE_VAR];
      const config = loadAuthConfig();
      expect(authenticate(config, `Bearer ${server}`)).toEqual({ ok: true, callerClass: 'server' });
    } finally {
      for (const [key, value] of [[SERVER_VAR, saved.s], [WORKER_VAR, saved.w], [DISABLE_VAR, saved.d]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('authenticate', () => {
  const server = newToken();
  const worker = newToken();
  const config = loadAuthConfig({ [SERVER_VAR]: server, [WORKER_VAR]: worker });

  it('refuses a request with no Authorization header as missing', () => {
    expect(authenticate(config, undefined)).toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses an empty Authorization header', () => {
    expect(authenticate(config, '').ok).toBe(false);
  });

  it('refuses the Basic scheme as malformed', () => {
    expect(authenticate(config, `Basic ${Buffer.from('user:pass').toString('base64')}`)).toEqual({ ok: false, reason: 'malformed' });
    // A valid token under another scheme is still refused.
    expect(authenticate(config, `Basic ${server}`)).toEqual({ ok: false, reason: 'malformed' });
    expect(authenticate(config, `Token ${server}`)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses a bare token with no scheme as malformed', () => {
    expect(authenticate(config, server)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('refuses Bearer with no token as malformed', () => {
    expect(authenticate(config, 'Bearer')).toEqual({ ok: false, reason: 'malformed' });
    expect(authenticate(config, 'Bearer ')).toEqual({ ok: false, reason: 'malformed' });
    expect(authenticate(config, 'Bearer   ')).toEqual({ ok: false, reason: 'malformed' });
  });

  it('accepts the scheme in lower and mixed case (RFC 7235: the scheme is case-insensitive)', () => {
    expect(authenticate(config, `bearer ${server}`)).toEqual({ ok: true, callerClass: 'server' });
    expect(authenticate(config, `BEARER ${worker}`)).toEqual({ ok: true, callerClass: 'worker' });
    expect(authenticate(config, `BeArEr ${server}`)).toEqual({ ok: true, callerClass: 'server' });
  });

  it('refuses a wrong token as invalid', () => {
    expect(authenticate(config, `Bearer ${newToken()}`)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses a same-length token that is one character off, for each configured token', () => {
    expect(oneCharOff(server)).toHaveLength(server.length);
    expect(authenticate(config, `Bearer ${oneCharOff(server)}`)).toEqual({ ok: false, reason: 'invalid' });
    expect(authenticate(config, `Bearer ${oneCharOff(worker)}`)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses a prefix, an extension and a doubled form of a valid token', () => {
    expect(authenticate(config, `Bearer ${server.slice(0, -1)}`).ok).toBe(false);
    expect(authenticate(config, `Bearer ${server}x`).ok).toBe(false);
    expect(authenticate(config, `Bearer ${server}${server}`).ok).toBe(false);
    expect(authenticate(config, `Bearer ${server} ${worker}`).ok).toBe(false);
  });

  it('answers with the server class for the server token and the worker class for the worker token', () => {
    expect(authenticate(config, `Bearer ${server}`)).toEqual({ ok: true, callerClass: 'server' });
    expect(authenticate(config, `Bearer ${worker}`)).toEqual({ ok: true, callerClass: 'worker' });
  });

  it('accepts a single-element header array and refuses a longer one', () => {
    expect(authenticate(config, [`Bearer ${server}`])).toEqual({ ok: true, callerClass: 'server' });
    expect(authenticate(config, [`Bearer ${server}`, `Bearer ${server}`]).ok).toBe(false);
    expect(authenticate(config, [])).toMatchObject({ ok: false });
  });

  it('never puts a presented or configured token in its result', () => {
    const presented = newToken();
    for (const header of [undefined, `Basic ${presented}`, `Bearer ${presented}`, `Bearer ${server}`, `Bearer ${worker}`]) {
      const result = JSON.stringify(authenticate(config, header));
      expect(holds(result, presented)).toBe(false);
      expect(holds(result, server)).toBe(false);
      expect(holds(result, worker)).toBe(false);
    }
  });

  it('compares SHA-256 digests with timingSafeEqual against BOTH tokens on every call, with no short circuit', () => {
    const spy = vi.mocked(nodeCrypto.timingSafeEqual);
    const cases: Array<[string, string]> = [
      ['the server token', `Bearer ${server}`],
      ['the worker token', `Bearer ${worker}`],
      ['a wrong token', `Bearer ${newToken()}`],
      ['a token of another length', 'Bearer short'],
      ['a very long token', `Bearer ${'x'.repeat(5000)}`],
    ];
    for (const [label, header] of cases) {
      spy.mockClear();
      authenticate(config, header);
      expect(spy.mock.calls.length, label).toBe(2);
      for (const [a, b] of spy.mock.calls) {
        // Digests, not the tokens: both buffers are 32 bytes whatever the token length.
        expect((a as Buffer).length, label).toBe(32);
        expect((b as Buffer).length, label).toBe(32);
      }
    }
  });

  it('does not compare anything for a request that carries no usable token', () => {
    const spy = vi.mocked(nodeCrypto.timingSafeEqual);
    spy.mockClear();
    authenticate(config, undefined);
    authenticate(config, 'Basic abc');
    authenticate(config, 'Bearer');
    expect(spy).not.toHaveBeenCalled();
  });

  describe('with authentication disabled', () => {
    const open = loadAuthConfig({ [DISABLE_VAR]: 'true' });

    it('lets a request with no header through as the open class', () => {
      expect(authenticate(open, undefined)).toEqual({ ok: true, callerClass: 'open' });
    });

    it('lets a request with any header through as the open class, as the plugin did before authentication existed', () => {
      expect(authenticate(open, 'Basic abc')).toEqual({ ok: true, callerClass: 'open' });
      expect(authenticate(open, `Bearer ${newToken()}`)).toEqual({ ok: true, callerClass: 'open' });
    });
  });
});

describe('the tool classes (design D1)', () => {
  /** Decided in this test on purpose: a tool added to the plugin fails the union check below until its class is chosen here. */
  const DECIDED_WORKER_TOOLS = [
    'collection_initialize',
    'knowledge_chunk',
    'vector_delete',
    'vector_list',
    'vector_query',
    'vector_store',
    'vector_update_payload',
  ];
  const DECIDED_SERVER_ONLY_TOOLS = [
    'collection_stats',
    'kubectl_apply',
    'kubectl_exec_command',
    'kubectl_get_resource_json',
    'kubectl_logs',
    'kubectl_version',
    'vector_delete_all',
    'vector_get',
    'vector_search',
    'vector_search_keywords',
  ];
  const registered = TOOLS.map((tool) => tool.name).sort();

  it('has a decided class for every tool the plugin registers, and no decision for a tool it does not', () => {
    expect([...DECIDED_WORKER_TOOLS, ...DECIDED_SERVER_ONLY_TOOLS].sort()).toEqual(registered);
    expect(registered).toHaveLength(17);
  });

  it('keeps the worker list an explicit Set of exactly the seven tools', () => {
    expect(WORKER_TOOLS).toBeInstanceOf(Set);
    expect([...WORKER_TOOLS].sort()).toEqual([...DECIDED_WORKER_TOOLS].sort());
    expect(WORKER_TOOLS.size).toBe(7);
  });

  it('lets the server class invoke every one of the 17 tools', () => {
    for (const tool of registered) {
      expect(isToolPermitted('server', tool), tool).toBe(true);
    }
  });

  it('lets the worker class invoke exactly the seven decided tools', () => {
    for (const tool of DECIDED_WORKER_TOOLS) {
      expect(isToolPermitted('worker', tool), tool).toBe(true);
    }
    for (const tool of DECIDED_SERVER_ONLY_TOOLS) {
      expect(isToolPermitted('worker', tool), tool).toBe(false);
    }
  });

  it('denies a worker every tool outside its list that the registry does not know either (deny by default)', () => {
    for (const tool of ['unknown_tool', '', ' vector_query', 'vector_query ', 'VECTOR_QUERY', 'vector_query\u0000', 'kubectl_apply\n']) {
      expect(isToolPermitted('worker', tool), JSON.stringify(tool)).toBe(false);
    }
  });

  it('is not a plain-object lookup: names that are properties of every object are denied to a worker', () => {
    for (const tool of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__', 'isPrototypeOf', 'toLocaleString']) {
      expect(isToolPermitted('worker', tool), tool).toBe(false);
    }
  });

  it('denies a worker anything that is not a string', () => {
    for (const tool of [undefined, null, 0, 1, true, {}, [], ['vector_query'], { toString: () => 'vector_query' }]) {
      expect(isToolPermitted('worker', tool as unknown), String(typeof tool)).toBe(false);
    }
  });

  it('lets the open class (authentication disabled) invoke whatever it did before', () => {
    for (const tool of registered) {
      expect(isToolPermitted('open', tool), tool).toBe(true);
    }
  });
});

describe('isCollectionPermitted (GitHub #644)', () => {
  it('lets a worker tool name the knowledge base and nothing else', () => {
    expect(isCollectionPermitted('worker', 'vector_delete', { collection: 'knowledge-base' })).toBe(true);
    for (const args of [{ collection: 'capabilities' }, {}, undefined, null, 'knowledge-base']) {
      expect(isCollectionPermitted('worker', 'vector_delete', args), JSON.stringify(args)).toBe(false);
    }
  });

  it('scopes every tool it is not told takes no collection, a tool added to the worker list later included', () => {
    expect(isCollectionPermitted('worker', 'a_tool_added_later', {})).toBe(false);
    expect(isCollectionPermitted('worker', undefined, {})).toBe(false);
    expect(isCollectionPermitted('worker', 'knowledge_chunk', {})).toBe(true);
  });

  it('does not limit the server class or a plugin with authentication disabled', () => {
    for (const callerClass of ['server', 'open'] as const) {
      expect(isCollectionPermitted(callerClass, 'vector_delete', { collection: 'capabilities' })).toBe(true);
      expect(isCollectionPermitted(callerClass, 'vector_delete', {})).toBe(true);
    }
  });

  it('denies a caller class it does not know', () => {
    expect(isCollectionPermitted('other' as never, 'vector_query', { collection: 'knowledge-base' })).toBe(false);
  });
});
