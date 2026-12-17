/**
 * Unit Tests: redactSensitiveHeaders (PRD #621 remediation HIGH-1)
 *
 * The front HTTP layer (mcp.ts) logs incoming requests at debug level. Logging
 * req.headers verbatim leaked credential headers — Authorization,
 * X-Nlp-Ms-Authorization, and (PRD #621) X-Nlp-Ms-Git-Token — violating the
 * "token never appears in logs" success criterion. This pins the redaction.
 */

import { describe, test, expect } from 'vitest';
import {
  redactSensitiveHeaders,
  REDACTED_PLACEHOLDER,
  SENSITIVE_HEADER_NAMES,
} from '../../../src/interfaces/header-redaction';

describe('redactSensitiveHeaders (PRD #621 HIGH-1)', () => {
  test('redacts X-Nlp-Ms-Git-Token (the per-request credential)', () => {
    const out = redactSensitiveHeaders({
      'x-nlp-ms-git-token': 'ghp_supersecret_value',
      'content-type': 'application/json',
    });
    expect(out['x-nlp-ms-git-token']).toBe(REDACTED_PLACEHOLDER);
    // Non-sensitive headers are preserved verbatim.
    expect(out['content-type']).toBe('application/json');
    expect(JSON.stringify(out)).not.toContain('ghp_supersecret_value');
  });

  test('redacts Authorization and X-Nlp-Ms-Authorization', () => {
    const out = redactSensitiveHeaders({
      authorization: 'Bearer secret-jwt-aaa',
      'x-nlp-ms-authorization': 'Bearer secret-jwt-bbb',
    });
    expect(out.authorization).toBe(REDACTED_PLACEHOLDER);
    expect(out['x-nlp-ms-authorization']).toBe(REDACTED_PLACEHOLDER);
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('secret-jwt-aaa');
    expect(serialized).not.toContain('secret-jwt-bbb');
  });

  test('is case-insensitive on header names', () => {
    const out = redactSensitiveHeaders({
      'X-Nlp-Ms-Git-Token': 'MixedCaseSecret',
      Authorization: 'Bearer UpperSecret',
    });
    expect(out['X-Nlp-Ms-Git-Token']).toBe(REDACTED_PLACEHOLDER);
    expect(out.Authorization).toBe(REDACTED_PLACEHOLDER);
    expect(JSON.stringify(out)).not.toContain('Secret');
  });

  test('preserves non-sensitive headers and does not mutate the input', () => {
    const input = {
      'content-type': 'application/json',
      'x-session-id': 'sess-123',
      'user-agent': 'curl/8',
      authorization: 'Bearer keep-out',
    };
    const out = redactSensitiveHeaders(input);
    expect(out['content-type']).toBe('application/json');
    expect(out['x-session-id']).toBe('sess-123');
    expect(out['user-agent']).toBe('curl/8');
    // Input object is untouched.
    expect(input.authorization).toBe('Bearer keep-out');
  });

  // GitHub issue #406 (code review CR-001): the Mcp-Session-Id header is caller-supplied, and a server that does not hold the
  // session it names still serves the request, so the value is whatever the caller sent. The debug line that logs the headers
  // comes before any routing, so the value is redacted there, whatever its length and whatever case the name is in.
  test.each(['mcp-session-id', 'Mcp-Session-Id', 'MCP-SESSION-ID'])('redacts %s, a caller-supplied value of any length', (name) => {
    for (const value of ['a', 'secret12', '6c1d9a52-7e3b-4f08-8a1c-0123456789ab', 'x'.repeat(300)]) {
      const out = redactSensitiveHeaders({ [name]: value, 'content-type': 'application/json' });
      expect(out[name]).toBe(REDACTED_PLACEHOLDER);
      expect(out['content-type']).toBe('application/json');
      if (value.length > 1) expect(JSON.stringify(out)).not.toContain(value);
    }
  });

  test('handles undefined headers', () => {
    expect(redactSensitiveHeaders(undefined)).toEqual({});
  });

  test('the sensitive set includes the credential headers', () => {
    expect(SENSITIVE_HEADER_NAMES.has('x-nlp-ms-git-token')).toBe(true);
    expect(SENSITIVE_HEADER_NAMES.has('authorization')).toBe(true);
    expect(SENSITIVE_HEADER_NAMES.has('x-nlp-ms-authorization')).toBe(true);
  });

  // GitHub issue #368: a Host value can carry user info (`user:secret@host`). Such a Host is malformed and refused with
  // 400 (#365), but the debug line that logs the headers comes first. A malformed Host is redacted whole: the parser
  // could not separate its user info from the rest. A valid Host is kept, so the line still tells which host was asked.
  describe('the Host header (#368)', () => {
    test.each(['user:USERINFOCANARY@nlp-ms.example', 'USERINFOCANARY@nlp-ms.example:8180', 'x:99999', 'a b', '['])(
      'a malformed Host %j is redacted',
      (host) => {
        const out = redactSensitiveHeaders({ host, 'user-agent': 'curl/8' });

        expect(out).toEqual({ host: REDACTED_PLACEHOLDER, 'user-agent': 'curl/8' });
      }
    );

    test.each(['nlp-ms.example', 'nlp-ms.127.0.0.1.nip.io:8180', '[::1]:3456', ''])('a valid Host %j is kept', (host) => {
      expect(redactSensitiveHeaders({ host })).toEqual({ host });
    });
  });
});
