/**
 * Unit Tests: Bearer token authentication (CR-009 group 5.1)
 *
 * bearer-auth.ts is a security control, so the negative cases are the point:
 * unconfigured server, missing header, malformed value, wrong scheme, wrong
 * token, and the constant-time comparison's length-mismatch path.
 *
 * The real exported functions run against a hand-built IncomingMessage-shaped
 * headers bag — Node lowercases header names on a real request, so the fixtures
 * use lowercase keys.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { authMode, checkBearerAuth } from '../../../src/interfaces/bearer-auth';

function req(headers: Record<string, string | string[] | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

const CONFIGURED_TOKEN = 'unit-test-bearer-token';

let savedToken: string | undefined;

beforeEach(() => {
  savedToken = process.env.NLP_MS_AUTH_TOKEN;
  process.env.NLP_MS_AUTH_TOKEN = CONFIGURED_TOKEN;
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.NLP_MS_AUTH_TOKEN;
  else process.env.NLP_MS_AUTH_TOKEN = savedToken;
});

describe('checkBearerAuth — server not configured', () => {
  test('rejects every request when NLP_MS_AUTH_TOKEN is unset, even a well-formed one', () => {
    delete process.env.NLP_MS_AUTH_TOKEN;

    const result = checkBearerAuth(req({ authorization: `Bearer ${CONFIGURED_TOKEN}` }));

    expect(result.authorized).toBe(false);
    expect(result.identity).toBeUndefined();
    expect(result.message).toBe(
      'Authentication is not configured. Set NLP_MS_AUTH_TOKEN in your deployment.'
    );
  });

  test('rejects when NLP_MS_AUTH_TOKEN is set to an empty string (falsy, not "no token required")', () => {
    process.env.NLP_MS_AUTH_TOKEN = '';

    const result = checkBearerAuth(req({ authorization: 'Bearer anything' }));

    expect(result.authorized).toBe(false);
    expect(result.message).toContain('Authentication is not configured');
  });
});

describe('checkBearerAuth — missing or malformed Authorization header', () => {
  test('rejects a request with no auth header at all', () => {
    const result = checkBearerAuth(req({}));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe(
      'Authentication required. Provide Authorization: Bearer <token> header.'
    );
  });

  test('rejects a header with no space — no scheme/token split is possible', () => {
    const result = checkBearerAuth(req({ authorization: CONFIGURED_TOKEN }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authorization format. Expected: Bearer <token>');
  });

  test('rejects a scheme-only header ("Bearer" with nothing after it)', () => {
    // The header is trimmed first, so a trailing space is gone before the split —
    // this lands on the no-space branch, not on a separate empty-token branch.
    const result = checkBearerAuth(req({ authorization: 'Bearer ' }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authorization format. Expected: Bearer <token>');
  });

  test('rejects an empty-string header value', () => {
    // '' is falsy, so this is treated as "no header provided" rather than as a
    // malformed one.
    const result = checkBearerAuth(req({ authorization: '' }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe(
      'Authentication required. Provide Authorization: Bearer <token> header.'
    );
  });

  test('rejects a non-Bearer scheme (Basic) even when the credential matches', () => {
    const result = checkBearerAuth(req({ authorization: `Basic ${CONFIGURED_TOKEN}` }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authorization format. Expected: Bearer <token>');
  });

  test('rejects a scheme that merely starts with "bearer" (Bearerx)', () => {
    const result = checkBearerAuth(req({ authorization: `Bearerx ${CONFIGURED_TOKEN}` }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authorization format. Expected: Bearer <token>');
  });

  test('accepts the Bearer scheme case-insensitively (RFC 7235)', () => {
    for (const scheme of ['Bearer', 'bearer', 'BEARER', 'BeArEr']) {
      const result = checkBearerAuth(req({ authorization: `${scheme} ${CONFIGURED_TOKEN}` }));
      expect(result.authorized).toBe(true);
    }
  });

  test('tolerates leading/trailing whitespace and extra space between scheme and token', () => {
    const result = checkBearerAuth(req({ authorization: `   Bearer   ${CONFIGURED_TOKEN}   ` }));

    expect(result.authorized).toBe(true);
    expect(result.identity).toEqual({ userId: 'anonymous', groups: [], source: 'token' });
  });
});

describe('checkBearerAuth — header source and array normalization', () => {
  test('prefers x-nlp-ms-authorization over authorization (K8s API-server proxy case)', () => {
    const result = checkBearerAuth(
      req({
        'x-nlp-ms-authorization': `Bearer ${CONFIGURED_TOKEN}`,
        authorization: 'Bearer k8s-service-account-token-that-overwrote-the-real-one',
      })
    );

    expect(result.authorized).toBe(true);
  });

  test('a bad x-nlp-ms-authorization is NOT retried against authorization', () => {
    const result = checkBearerAuth(
      req({
        'x-nlp-ms-authorization': 'Bearer wrong-token',
        authorization: `Bearer ${CONFIGURED_TOKEN}`,
      })
    );

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authentication token.');
  });

  test('falls back to authorization when x-nlp-ms-authorization is absent', () => {
    const result = checkBearerAuth(req({ authorization: `Bearer ${CONFIGURED_TOKEN}` }));

    expect(result.authorized).toBe(true);
  });

  test('uses the first entry when the header arrives as an array', () => {
    const result = checkBearerAuth(
      req({ authorization: [`Bearer ${CONFIGURED_TOKEN}`, 'Bearer decoy'] })
    );

    expect(result.authorized).toBe(true);
  });

  test('rejects an empty array header (truthy object, but no usable value)', () => {
    const result = checkBearerAuth(req({ authorization: [] }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authorization format. Expected: Bearer <token>');
  });
});

describe('checkBearerAuth — token comparison', () => {
  test('authorizes an exact token match and returns the fixed token identity', () => {
    const result = checkBearerAuth(req({ authorization: `Bearer ${CONFIGURED_TOKEN}` }));

    expect(result.authorized).toBe(true);
    expect(result.message).toBeUndefined();
    expect(result.identity).toEqual({ userId: 'anonymous', groups: [], source: 'token' });
  });

  test('rejects a same-length token that differs in one character', () => {
    const nearMiss = `${CONFIGURED_TOKEN.slice(0, -1)}X`;
    expect(nearMiss).toHaveLength(CONFIGURED_TOKEN.length);

    const result = checkBearerAuth(req({ authorization: `Bearer ${nearMiss}` }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authentication token.');
    expect(result.identity).toBeUndefined();
  });

  test('rejects a shorter token without throwing (timingSafeEqual would throw on unequal lengths)', () => {
    const result = checkBearerAuth(req({ authorization: 'Bearer short' }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authentication token.');
  });

  test('rejects a longer token, and a correct-token prefix does not authorize', () => {
    const result = checkBearerAuth(req({ authorization: `Bearer ${CONFIGURED_TOKEN}-extra` }));

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authentication token.');
  });

  test('is case-sensitive on the token itself (only the scheme is case-insensitive)', () => {
    const result = checkBearerAuth(
      req({ authorization: `Bearer ${CONFIGURED_TOKEN.toUpperCase()}` })
    );

    expect(result.authorized).toBe(false);
    expect(result.message).toBe('Invalid authentication token.');
  });

  test('compares by UTF-8 bytes, so a multibyte token matches itself', () => {
    process.env.NLP_MS_AUTH_TOKEN = 'tökén-π-🔐';

    expect(checkBearerAuth(req({ authorization: 'Bearer tökén-π-🔐' })).authorized).toBe(true);
    // Same character count, different bytes — must not match.
    expect(checkBearerAuth(req({ authorization: 'Bearer token-p-🔐' })).authorized).toBe(false);
  });
});

describe('authMode', () => {
  let savedSwitch: string | undefined;

  beforeEach(() => {
    savedSwitch = process.env.NLP_MS_AUTH_DISABLED;
    delete process.env.NLP_MS_AUTH_DISABLED;
  });

  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.NLP_MS_AUTH_DISABLED;
    else process.env.NLP_MS_AUTH_DISABLED = savedSwitch;
  });

  test.each<[string, string | undefined, string | undefined, string]>([
    ['a token', 'set', undefined, 'token'],
    ['a token and the switch', 'set', 'true', 'token'],
    ['no token and the switch', undefined, 'true', 'disabled'],
    ['an empty token and the switch', '', 'true', 'disabled'],
    ['neither', undefined, undefined, 'unconfigured'],
    ['an empty token', '', undefined, 'unconfigured'],
    ['a switch that does not say exactly true', undefined, 'TRUE', 'unconfigured'],
    ['the switch set to false', undefined, 'false', 'unconfigured'],
  ])('%s is %s', (_name, token, disabled, mode) => {
    if (token === undefined) delete process.env.NLP_MS_AUTH_TOKEN;
    else process.env.NLP_MS_AUTH_TOKEN = token;
    if (disabled !== undefined) process.env.NLP_MS_AUTH_DISABLED = disabled;

    expect(authMode()).toBe(mode);
  });

  test('reads the environment on every call', () => {
    expect(authMode()).toBe('token');
    delete process.env.NLP_MS_AUTH_TOKEN;
    expect(authMode()).toBe('unconfigured');
    process.env.NLP_MS_AUTH_TOKEN = 'set-again';
    expect(authMode()).toBe('token');
  });
});
