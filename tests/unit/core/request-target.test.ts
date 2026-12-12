/**
 * GitHub issue #365: which Host header values are malformed.
 *
 * The server answers 400 to a request whose Host is not a valid authority (RFC 9112 section 3.2 requires a 400 for a
 * Host with an invalid field value), and records no server.address for it on the trace. Malformed: a value WHATWG
 * `new URL('http://' + host)` cannot parse (a port above 65535, an unclosed IPv6 bracket, a second colon, a space), and
 * a value holding a character that ends an authority or adds user info (`/ \ ? # @`, whitespace), which the URL
 * parser would accept by reading only part of the value as the host.
 *
 * An absent or empty Host is not malformed: HTTP/1.1 allows an empty Host, and Node refuses a missing one itself.
 */
import { describe, expect, test } from 'vitest';
import { isMalformedHostHeader } from '../../../src/core/request-target';

describe('isMalformedHostHeader (#365)', () => {
  test.each([
    undefined,
    '',
    'localhost',
    'localhost:3456',
    '127.0.0.1:8180',
    'nlp-ms.127.0.0.1.nip.io',
    'nlp-ms.127.0.0.1.nip.io:8180',
    '[::1]:3456',
    'EXAMPLE.com:80',
    'x:',
    'x:65535',
  ])('%j is a valid Host', (host) => {
    expect(isMalformedHostHeader(host)).toBe(false);
  });

  test.each([
    'x:99999',
    'x:65536',
    'nlp-ms.127.0.0.1.nip.io:99999',
    '[',
    '[::1',
    'a:b:c',
    'x:abc',
    'x:-1',
    'a b',
    'a\tb',
    'a/b',
    'a\\b',
    'a?b',
    'a#b',
    'user@x',
    'user:pass@x:80',
  ])('%j is malformed', (host) => {
    expect(isMalformedHostHeader(host)).toBe(true);
  });
});
