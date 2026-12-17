import { describe, test, expect } from 'vitest';
import { sanitizeRequestUrlForLogging, REDACTED_QUERY_PLACEHOLDER } from '../../../src/interfaces/rest-api';
import { UNPARSEABLE_URL_PATH } from '../../../src/core/request-target';

describe('sanitizeRequestUrlForLogging', () => {
  describe('Positive Cases', () => {
    test('redacts a credential-bearing repo= query param', () => {
      const url = '/api/v1/version?repo=https://user:supersecret@github.com/org/repo';
      expect(sanitizeRequestUrlForLogging(url)).toBe(`/api/v1/version${REDACTED_QUERY_PLACEHOLDER}`);
    });

    test('redacts any query string regardless of param name (no allowlist to bypass)', () => {
      const url = '/api/v1/knowledge?q=foo&token=abc123&limit=20';
      expect(sanitizeRequestUrlForLogging(url)).toBe(`/api/v1/knowledge${REDACTED_QUERY_PLACEHOLDER}`);
    });

    test('preserves the path unchanged', () => {
      const url = '/api/v1/knowledge/source/my-source/reingest?force=true';
      expect(sanitizeRequestUrlForLogging(url)).toBe(`/api/v1/knowledge/source/my-source/reingest${REDACTED_QUERY_PLACEHOLDER}`);
    });

    test('preserves a hash fragment after the redacted query string', () => {
      const url = '/api/v1/version?repo=https://user:secret@host#section';
      expect(sanitizeRequestUrlForLogging(url)).toBe(`/api/v1/version${REDACTED_QUERY_PLACEHOLDER}#section`);
    });

    test('passes a URL with no query string through unchanged', () => {
      const url = '/api/v1/version';
      expect(sanitizeRequestUrlForLogging(url)).toBe('/api/v1/version');
    });

    test('passes a URL with no query string but a hash through unchanged', () => {
      const url = '/api/v1/version#section';
      expect(sanitizeRequestUrlForLogging(url)).toBe('/api/v1/version#section');
    });
  });

  describe('Negative / Edge Cases', () => {
    test('returns undefined unchanged', () => {
      expect(sanitizeRequestUrlForLogging(undefined)).toBeUndefined();
    });

    test('returns empty string unchanged', () => {
      expect(sanitizeRequestUrlForLogging('')).toBe('');
    });

    test('redacts an empty query string (URL ends in bare "?")', () => {
      const url = '/api/v1/version?';
      expect(sanitizeRequestUrlForLogging(url)).toBe(`/api/v1/version${REDACTED_QUERY_PLACEHOLDER}`);
    });

    test('a malformed query cannot throw', () => {
      const url = '/api/v1/version?%zz-not-valid-percent-encoding';
      expect(() => sanitizeRequestUrlForLogging(url)).not.toThrow();
      expect(sanitizeRequestUrlForLogging(url)).toBe(`/api/v1/version${REDACTED_QUERY_PLACEHOLDER}`);
    });
  });

  // GitHub issue #368: Node passes an absolute-form request-target (`http://user:secret@host/path`) to the handler
  // unchanged, and the router's parse reads user info from a scheme-relative `//user:secret@host/path` and from
  // `/\user:secret@host/path` too. Such a target is logged as the path the router matches, so neither its authority (user
  // info included) nor its fragment is logged; the query is still replaced by the placeholder.
  describe('a request-target that is not in origin form is logged as the router\'s path (#368)', () => {
    const SECRET = 'USERINFOCANARY';

    test.each([
      {
        name: 'absolute-form with user info and a query',
        url: `http://user:${SECRET}@nlp-ms.example/api/v1/knowledge/search?q=a`,
        logged: `/api/v1/knowledge/search${REDACTED_QUERY_PLACEHOLDER}`,
      },
      {
        name: 'absolute-form with user info, no query',
        url: `http://user:${SECRET}@nlp-ms.example/api/v1/knowledge/search`,
        logged: '/api/v1/knowledge/search',
      },
      {
        name: 'absolute-form with user info and a fragment: the fragment is dropped',
        url: `https://user:${SECRET}@nlp-ms.example/api/v1/version?q=a#FRAGMENTCANARY`,
        logged: `/api/v1/version${REDACTED_QUERY_PLACEHOLDER}`,
      },
      {
        name: 'a "?" only in the fragment is not a query',
        url: `http://user:${SECRET}@nlp-ms.example/api/v1/version#a?b`,
        logged: '/api/v1/version',
      },
      { name: 'a user name only', url: `http://${SECRET}@nlp-ms.example/api/v1/version`, logged: '/api/v1/version' },
      { name: 'a password only', url: `http://:${SECRET}@nlp-ms.example/api/v1/version`, logged: '/api/v1/version' },
      {
        name: 'a second "@" (the parser takes the last one)',
        url: `http://user:p@${SECRET}@nlp-ms.example/api/v1/version`,
        logged: '/api/v1/version',
      },
      { name: 'an upper-case scheme', url: `HTTP://user:${SECRET}@nlp-ms.example/api/v1/version`, logged: '/api/v1/version' },
      { name: 'a scheme the parser does not know', url: `foo://user:${SECRET}@nlp-ms.example/api/v1/version`, logged: '/api/v1/version' },
      { name: 'no path', url: `http://user:${SECRET}@nlp-ms.example`, logged: '/' },
      {
        name: 'dot segments are resolved the router\'s way',
        url: `http://user:${SECRET}@nlp-ms.example/api/v1/openapi/../version`,
        logged: '/api/v1/version',
      },
      {
        name: 'scheme-relative with user info',
        url: `//user:${SECRET}@nlp-ms.example/api/v1/openapi?q=a`,
        logged: `/api/v1/openapi${REDACTED_QUERY_PLACEHOLDER}`,
      },
      {
        name: 'a backslash after the first slash, which the parser reads as scheme-relative',
        url: `/\\user:${SECRET}@nlp-ms.example/api/v1/openapi`,
        logged: '/api/v1/openapi',
      },
      {
        name: 'absolute-form without user info: the host is not logged either',
        url: 'http://nlp-ms.example/api/v1/version?q=a',
        logged: `/api/v1/version${REDACTED_QUERY_PLACEHOLDER}`,
      },
      { name: 'scheme-relative without user info', url: '//nlp-ms.example/api/v1/openapi', logged: '/api/v1/openapi' },
      { name: 'the asterisk-form of OPTIONS *', url: '*', logged: '/*' },
    ])('$name', ({ url, logged }) => {
      const sanitized = sanitizeRequestUrlForLogging(url);

      expect(sanitized).toBe(logged);
      expect(sanitized).not.toMatch(/USERINFOCANARY|FRAGMENTCANARY|nlp-ms\.example|user:/);
    });
  });

  // A request-target the router cannot parse gets a 400 before it reaches a route (#365), but the first log line of the
  // request comes before that answer. Its raw text may hold user info the parser could not separate from the host (a
  // "/" in the password ends the authority early), so none of it is logged.
  describe('a request-target that does not parse is logged as a placeholder (#368)', () => {
    test.each([
      'http://user:USERINFOCANARY@x:99999/healthz?token=QUERYCANARY#FRAGMENTCANARY',
      'http://user:pa/USERINFOCANARY@nlp-ms.example/api/v1/version',
      '//',
      '//:99999/x',
      '//[/api/v1/openapi',
    ])('%s', (url) => {
      expect(() => sanitizeRequestUrlForLogging(url)).not.toThrow();
      expect(sanitizeRequestUrlForLogging(url)).toBe(UNPARSEABLE_URL_PATH);
    });
  });
});
