/**
 * Unit tests of the pure helpers behind the MCP session hardening (GitHub #436 and #438, OpenSpec change
 * harden-mcp-session-handling): the short session reference for logs (D1), the in-flight request id claim (D2) and the
 * session cap setting (D3). The server behaviour built on them is pinned in mcp-session-hardening.test.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  DEFAULT_MAX_SESSIONS,
  MAX_HELD_REQUEST_IDS,
  MAX_REQUEST_ID_LENGTH,
  MAX_SESSIONS_INVALID_LOG_MESSAGE,
  REQUEST_ID_REFUSED_LOG_MESSAGE,
  SESSION_LIMIT_LOG_MESSAGE,
  claimRequestIds,
  parseMaxSessions,
  shortSessionRef,
} from '../../../src/interfaces/mcp-session-limits';

const request = (id: unknown, method = 'tools/call') => ({ jsonrpc: '2.0', id, method, params: {} });

describe('shortSessionRef', () => {
  test('is the first 12 hex characters of the SHA-256 of the id', () => {
    const id = randomUUID();
    expect(shortSessionRef(id)).toBe(createHash('sha256').update(id).digest('hex').slice(0, 12));
    expect(shortSessionRef(id)).toMatch(/^[0-9a-f]{12}$/);
  });

  test('is stable for one id and differs between ids', () => {
    const [a, b] = [randomUUID(), randomUUID()];
    expect(shortSessionRef(a)).toBe(shortSessionRef(a));
    expect(shortSessionRef(a)).not.toBe(shortSessionRef(b));
  });

  test('does not contain any 8-character window of the id it is made from', () => {
    const id = randomUUID();
    const ref = shortSessionRef(id);
    for (let start = 0; start + 8 <= id.length; start += 1) {
      expect(ref).not.toContain(id.slice(start, start + 8));
    }
  });
});

describe('parseMaxSessions', () => {
  test('the default is 10000', () => {
    expect(DEFAULT_MAX_SESSIONS).toBe(10000);
    expect(parseMaxSessions(undefined)).toEqual({ maxSessions: 10000, rejected: false });
  });

  test('an empty value keeps the default and is not reported as rejected', () => {
    expect(parseMaxSessions('')).toEqual({ maxSessions: 10000, rejected: false });
  });

  test('a positive integer is used', () => {
    expect(parseMaxSessions('3')).toEqual({ maxSessions: 3, rejected: false });
    expect(parseMaxSessions('250000')).toEqual({ maxSessions: 250000, rejected: false });
  });

  test.each(['0', '-5', 'abc', '10k', '1e3', '2.5', ' 5', '5 ', '+5', '0x10', 'NaN'])(
    'the value %j keeps the default and is reported as rejected',
    value => {
      expect(parseMaxSessions(value)).toEqual({ maxSessions: 10000, rejected: true });
    }
  );
});

describe('claimRequestIds', () => {
  test('claims the ids of the requests in a single message and releases them', () => {
    const inFlight = new Set<string | number>();
    const claim = claimRequestIds(inFlight, request(7));
    expect(claim.ok).toBe(true);
    expect([...inFlight]).toEqual([7]);
    if (claim.ok) claim.release();
    expect(inFlight.size).toBe(0);
  });

  test('claims every id of a batch', () => {
    const inFlight = new Set<string | number>();
    const claim = claimRequestIds(inFlight, [request(1), request('a'), request(2)]);
    expect(claim.ok).toBe(true);
    expect([...inFlight].sort()).toEqual([1, 2, 'a']);
  });

  test('refuses an id that is in flight and claims nothing of that body', () => {
    const inFlight = new Set<string | number>([7]);
    const claim = claimRequestIds(inFlight, [request(8), request(7)]);
    expect(claim).toEqual({ ok: false, reason: 'duplicate', duplicates: 1 });
    expect([...inFlight]).toEqual([7]);
  });

  test('refuses an id repeated inside one batch and claims nothing', () => {
    const inFlight = new Set<string | number>();
    expect(claimRequestIds(inFlight, [request(9), request(9)])).toEqual({ ok: false, reason: 'duplicate', duplicates: 1 });
    expect(inFlight.size).toBe(0);
  });

  test('a number and a string of the same digits are different ids', () => {
    const inFlight = new Set<string | number>([1]);
    expect(claimRequestIds(inFlight, request('1')).ok).toBe(true);
  });

  test('an id is claimable again after release', () => {
    const inFlight = new Set<string | number>();
    const first = claimRequestIds(inFlight, request(5));
    if (first.ok) first.release();
    expect(claimRequestIds(inFlight, request(5)).ok).toBe(true);
  });

  test('release is idempotent and does not free an id another claim holds', () => {
    const inFlight = new Set<string | number>();
    const first = claimRequestIds(inFlight, request(5));
    if (!first.ok) throw new Error('first claim refused');
    first.release();
    const second = claimRequestIds(inFlight, request(5));
    expect(second.ok).toBe(true);
    first.release();
    expect(inFlight.has(5)).toBe(true);
  });

  test('a notification carries no request id', () => {
    const inFlight = new Set<string | number>([7]);
    const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
    expect(claimRequestIds(inFlight, notification)).toMatchObject({ ok: true });
    expect([...inFlight]).toEqual([7]);
  });

  test('a response from the client carries no request id', () => {
    const inFlight = new Set<string | number>([7]);
    expect(claimRequestIds(inFlight, { jsonrpc: '2.0', id: 7, result: {} })).toMatchObject({ ok: true });
  });

  test.each([
    ['a null id', request(null)],
    ['an object id', request({ a: 1 })],
    ['a boolean id', request(true)],
    ['a missing id', { jsonrpc: '2.0', method: 'ping' }],
    ['a non-string method', { jsonrpc: '2.0', id: 3, method: 5 }],
  ])('%s claims nothing', (_label, message) => {
    const inFlight = new Set<string | number>();
    expect(claimRequestIds(inFlight, message)).toMatchObject({ ok: true });
    expect(inFlight.size).toBe(0);
  });

  test.each([undefined, null, 'text', 42, []])('a body of %j claims nothing and is accepted', body => {
    const inFlight = new Set<string | number>();
    expect(claimRequestIds(inFlight, body)).toMatchObject({ ok: true });
    expect(inFlight.size).toBe(0);
  });

  test('counts every repeat of an id in a refused body', () => {
    const inFlight = new Set<string | number>([7]);
    expect(claimRequestIds(inFlight, [request(7), request(7), request(8), request(8)])).toEqual({ ok: false, reason: 'duplicate', duplicates: 3 });
  });
});

describe('the bounds on the ids a session holds (review CR-005)', () => {
  test('the bounds are 128 characters and 1024 ids', () => {
    expect(MAX_REQUEST_ID_LENGTH).toBe(128);
    expect(MAX_HELD_REQUEST_IDS).toBe(1024);
  });

  test('a string id of the longest allowed length is claimed', () => {
    const inFlight = new Set<string | number>();
    const id = 'x'.repeat(MAX_REQUEST_ID_LENGTH);
    expect(claimRequestIds(inFlight, request(id)).ok).toBe(true);
    expect(inFlight.has(id)).toBe(true);
  });

  test('a string id one character over the bound is refused and nothing of the body is held', () => {
    const inFlight = new Set<string | number>();
    const claim = claimRequestIds(inFlight, [request(1), request('x'.repeat(MAX_REQUEST_ID_LENGTH + 1))]);
    expect(claim).toEqual({ ok: false, reason: 'id-too-long' });
    expect(inFlight.size).toBe(0);
  });

  test('a one-million-character id is refused without being held', () => {
    const inFlight = new Set<string | number>();
    const claim = claimRequestIds(inFlight, request('y'.repeat(1_000_000)));
    expect(claim).toEqual({ ok: false, reason: 'id-too-long' });
    expect(inFlight.size).toBe(0);
  });

  test('a number id is never too long, whatever its size', () => {
    const inFlight = new Set<string | number>();
    expect(claimRequestIds(inFlight, request(Number.MAX_SAFE_INTEGER)).ok).toBe(true);
    expect(claimRequestIds(inFlight, request(1e300)).ok).toBe(true);
  });

  test('an id too long is reported before a duplicate', () => {
    const inFlight = new Set<string | number>([7]);
    expect(claimRequestIds(inFlight, [request(7), request('x'.repeat(500))])).toEqual({ ok: false, reason: 'id-too-long' });
  });

  const fill = (count: number): Set<string | number> => new Set<string | number>(Array.from({ length: count }, (_unused, index) => index));

  test('the last id under the cap is claimed and the next distinct one is refused, holding nothing', () => {
    const inFlight = fill(MAX_HELD_REQUEST_IDS - 1);
    expect(claimRequestIds(inFlight, request('last')).ok).toBe(true);
    expect(inFlight.size).toBe(MAX_HELD_REQUEST_IDS);

    const refused = claimRequestIds(inFlight, request('one-too-many'));
    expect(refused).toEqual({ ok: false, reason: 'too-many-ids' });
    expect(inFlight.size).toBe(MAX_HELD_REQUEST_IDS);
    expect(inFlight.has('one-too-many')).toBe(false);
  });

  test('a batch that would pass the cap is refused whole and holds nothing', () => {
    const inFlight = fill(MAX_HELD_REQUEST_IDS - 1);
    expect(claimRequestIds(inFlight, [request('a'), request('b')])).toEqual({ ok: false, reason: 'too-many-ids' });
    expect(inFlight.size).toBe(MAX_HELD_REQUEST_IDS - 1);
  });

  test('a duplicate at the cap is still reported as a duplicate', () => {
    const inFlight = fill(MAX_HELD_REQUEST_IDS);
    expect(claimRequestIds(inFlight, request(0))).toEqual({ ok: false, reason: 'duplicate', duplicates: 1 });
  });

  test('released ids make room again', () => {
    const inFlight = fill(MAX_HELD_REQUEST_IDS - 1);
    const claim = claimRequestIds(inFlight, request('last'));
    if (!claim.ok) throw new Error('claim refused');
    expect(claimRequestIds(inFlight, request('next')).ok).toBe(false);
    claim.release();
    expect(claimRequestIds(inFlight, request('next')).ok).toBe(true);
  });

  test('a notification claims nothing even at the cap', () => {
    const inFlight = fill(MAX_HELD_REQUEST_IDS);
    expect(claimRequestIds(inFlight, { jsonrpc: '2.0', method: 'notifications/initialized' }).ok).toBe(true);
  });
});

describe('the log messages operators and the integration test search for (review CR-007)', () => {
  // The integration test (tests/integration/tools/mcp-session-hardening.test.ts) and docs/troubleshooting.md quote these texts.
  // mcp-session-hardening.test.ts proves the server logs exactly these constants; this pins their text, so a rename fails a
  // unit test and is made on purpose, together with the integration test's constants and the docs.
  test('the request id refusal message', () => {
    expect(REQUEST_ID_REFUSED_LOG_MESSAGE).toBe('MCP request refused: a request id is already in flight, too long or too many are held');
  });

  test('the session cap refusal message', () => {
    expect(SESSION_LIMIT_LOG_MESSAGE).toBe('MCP session limit reached: initialize refused');
  });

  test('the invalid MCP_MAX_SESSIONS message', () => {
    expect(MAX_SESSIONS_INVALID_LOG_MESSAGE).toBe('MCP_MAX_SESSIONS is not a positive integer: using the default');
  });
});
