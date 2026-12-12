/**
 * Unit Tests: safeErrorText
 *
 * OpenSpec change log-vector-health-check-failure, design D1: the pure helper
 * that turns whatever `BaseVectorService.healthCheck()` caught into a bounded,
 * single-line, best-effort-redacted excerpt that is safe to put in a log line.
 *
 * Contract pinned here:
 * - text source: `error.message` for an `Error`, `String(error)` otherwise;
 * - a value that cannot be converted to a string (no prototype, a throwing
 *   toString) gives the fixed placeholder `[unprintable error]`, never a throw;
 * - every run of whitespace (newlines and tabs included) becomes one space and
 *   the text is trimmed, before the length check;
 * - URL user-info and URL query strings, `Bearer <token>` and the value of
 *   `key=value`, `key: value` and JSON `"key":"value"` pairs for credential-like
 *   keys are replaced with `***`;
 * - the result is at most `maxLength` (default 200) characters IN TOTAL, the
 *   `...(truncated)` marker (14 characters) included: longer text is cut to
 *   `maxLength - 14` characters plus the marker, text of at most `maxLength`
 *   characters is returned whole without the marker;
 * - redaction runs before truncation, so a secret cut in half by the bound can
 *   never leave a readable prefix behind.
 *
 * Every secret in this file is a fake.
 */

import { describe, test, expect } from 'vitest';
import { MAX_TEXT_BEFORE_REDACTION, safeErrorText } from '../../../src/core/safe-error-text';

const MARKER = '...(truncated)';

describe('safeErrorText', () => {
  describe('ordinary text', () => {
    test('returns a plain message unchanged', () => {
      expect(safeErrorText(new Error('Qdrant collection is unavailable'))).toBe(
        'Qdrant collection is unavailable'
      );
    });

    test.each([
      ['an ordinary transport failure', 'fetch failed'],
      [
        'a refused connection with host and port',
        'connect ECONNREFUSED 10.0.0.5:6333',
      ],
      [
        'a plugin HTTP failure with a benign body',
        'Plugin returned HTTP 500: Qdrant collection is unavailable',
      ],
    ])('leaves %s unchanged', (_label, message) => {
      expect(safeErrorText(new Error(message))).toBe(message);
    });

    test('collapses newlines, tabs and runs of spaces to single spaces', () => {
      const result = safeErrorText(
        new Error('line one\nline two\t\ttabbed   spaced\r\nend')
      );

      expect(result).toBe('line one line two tabbed spaced end');
    });

    test('the sanitised message never contains a line break or tab', () => {
      const result = safeErrorText(new Error('a\nb\rc\td\fe\vf'));

      expect(result).not.toMatch(/[\n\r\t\f\v]/);
    });
  });

  describe('trimming', () => {
    test('leading and trailing whitespace and newlines are removed', () => {
      expect(safeErrorText(new Error('  \n boom \t\n'))).toBe('boom');
    });

    test('a string input is trimmed too', () => {
      expect(safeErrorText('\n\n  plain failure \r\n')).toBe('plain failure');
    });

    test('whitespace inside the text is still collapsed, not removed', () => {
      expect(safeErrorText(new Error('\n first \n\n second \t'))).toBe(
        'first second'
      );
    });

    test('a whitespace-only message gives an empty string', () => {
      expect(safeErrorText(new Error(' \n\t \r\n '))).toBe('');
    });

    test('trims before the length check: 200 characters padded with whitespace come back whole, without the marker', () => {
      const core = 'a'.repeat(200);

      const result = safeErrorText(new Error(`  \n${core} \t\n`));

      expect(result).toBe(core);
      expect(result).not.toContain(MARKER);
    });

    test('trims before the cut: leading whitespace does not use up part of the 200-character budget', () => {
      const result = safeErrorText(new Error(`\n\n${'b'.repeat(500)}\n\n`));

      expect(result).toBe('b'.repeat(200 - MARKER.length) + MARKER);
    });
  });

  describe('truncation: the bound is a total, marker included', () => {
    test('a 5,000-character message gives exactly 200 characters ending with the marker', () => {
      const result = safeErrorText(new Error('x'.repeat(5000)));

      expect(result).toHaveLength(200);
      expect(result.endsWith(MARKER)).toBe(true);
      expect(result).toBe('x'.repeat(200 - MARKER.length) + MARKER);
    });

    test('the marker is exactly 14 characters', () => {
      expect(MARKER).toHaveLength(14);
    });

    test('a message of exactly 200 characters is returned whole, without the marker', () => {
      const message = 'a'.repeat(200);

      const result = safeErrorText(new Error(message));

      expect(result).toBe(message);
      expect(result).not.toContain(MARKER);
    });

    test('a message of 199 characters is returned whole, without the marker', () => {
      const message = 'a'.repeat(199);

      expect(safeErrorText(new Error(message))).toBe(message);
    });

    test('a message of 201 characters is cut to exactly 200 with the marker', () => {
      const result = safeErrorText(new Error('b'.repeat(201)));

      expect(result).toHaveLength(200);
      expect(result).toBe('b'.repeat(200 - MARKER.length) + MARKER);
    });

    test('honours an explicit maxLength, still counting the marker inside it', () => {
      const result = safeErrorText(new Error('z'.repeat(50)), 40);

      expect(result).toHaveLength(40);
      expect(result).toBe('z'.repeat(40 - MARKER.length) + MARKER);
    });

    test('an explicit maxLength leaves text that fits whole', () => {
      expect(safeErrorText(new Error('z'.repeat(40)), 40)).toBe('z'.repeat(40));
    });

    test('measures the length after whitespace is collapsed, not before', () => {
      // 40 words separated by 5 newlines each: 355 raw characters, but each
      // separator collapses to one space, leaving 199: it fits and must come
      // back whole, without the marker.
      const raw = Array.from({ length: 40 }, () => 'word').join('\n\n\n\n\n');
      const collapsed = Array.from({ length: 40 }, () => 'word').join(' ');
      expect(raw.length).toBeGreaterThan(200);
      expect(collapsed).toHaveLength(199);

      expect(safeErrorText(new Error(raw))).toBe(collapsed);
    });

    // With no room for the marker (maxLength of 14 or less) a plain cut still
    // honours the bound.
    describe('a maxLength too small for the marker', () => {
      const ALPHABET = 'abcdefghijklmnopqrstuvwxyz';

      test.each([
        [0, ''],
        [1, 'a'],
        [14, 'abcdefghijklmn'],
      ])('maxLength %i gives a hard cut to exactly that length, no marker', (maxLength, expected) => {
        const result = safeErrorText(new Error(ALPHABET), maxLength);

        expect(result).toBe(expected);
        expect(result).toHaveLength(maxLength);
        expect(result).not.toContain('...');
      });

      test('maxLength 15 is the first with room for the marker: a one-character cut plus the marker', () => {
        const result = safeErrorText(new Error(ALPHABET), 15);

        expect(result).toBe(`a${MARKER}`);
        expect(result).toHaveLength(15);
      });

      test.each([-1, -100])('a negative maxLength (%i) is treated as 0, not as a cut from the end', maxLength => {
        expect(safeErrorText(new Error(ALPHABET), maxLength)).toBe('');
      });

      test.each([0, 1, 14])('text that fits within maxLength %i is returned whole', maxLength => {
        const fitting = 'x'.repeat(maxLength);

        expect(safeErrorText(new Error(fitting), maxLength)).toBe(fitting);
      });
    });
  });

  describe('redaction', () => {
    test('removes URL user-info and the query string', () => {
      const result = safeErrorText(
        new Error('http://user:pass@host:6333/x?api-key=abc')
      );

      expect(result).toBe('http://***@host:6333/x?***');
      expect(result).not.toContain('user:pass');
      expect(result).not.toContain('api-key=abc');
    });

    test('removes URL user-info and a query string embedded in a longer message', () => {
      const result = safeErrorText(
        new Error(
          'request to https://admin:hunter2@qdrant.internal:6333/collections/things?token=abc123 failed with ECONNRESET'
        )
      );

      expect(result).not.toContain('hunter2');
      expect(result).not.toContain('abc123');
      expect(result).toContain('https://***@qdrant.internal:6333/collections/things');
      expect(result).toContain('failed with ECONNRESET');
    });

    test('replaces a bearer token', () => {
      expect(safeErrorText(new Error('Bearer abc.def.ghi'))).toBe('Bearer ***');
    });

    // The key:value rule must not see "Bearer" as the value and leave the
    // token behind: the exact output form is deliberately not pinned, only
    // that the token is gone.
    test.each([
      ['a header-style pair', 'Authorization: Bearer abc.def.ghi'],
      ['a key=value pair', 'authorization=Bearer abc.def.ghi'],
      ['a JSON-style pair', '{"Authorization":"Bearer abc.def.ghi"}'],
      [
        'a header-style pair inside a longer message',
        'upstream said 401 for Authorization: Bearer abc.def.ghi on retry',
      ],
    ])('leaves no bearer token behind for %s', (_label, input) => {
      expect(input).toContain('abc.def.ghi');

      const result = safeErrorText(new Error(input));

      expect(result).not.toContain('abc.def.ghi');
    });

    // The Bearer step must run BEFORE the key:value rule. The key rule's value
    // stops at ; , & ) ] } so, if it ran first, `Bearer abc<T>def-tail` would
    // be cut at the terminator and the tail of the token would be left behind
    // (observed with the order swapped: `Authorization: Bearer abc;def-tail`
    // gives `Authorization: ***;def-tail`). Every case above uses a token of
    // letters, digits and dots, which contains no terminator and cannot tell
    // the two orders apart.
    describe('a bearer token that contains a key-value terminator', () => {
      const TERMINATORS = [';', ',', '&', ')', ']', '}'];
      const BEARER_PAIRS: ReadonlyArray<readonly [string, string]> = [
        ['a header-style pair', 'Authorization: Bearer abc'],
        ['a key=value pair', 'authorization=Bearer abc'],
        ['a token key pair', 'token: Bearer abc'],
      ];

      test.each(
        TERMINATORS.flatMap(terminator =>
          BEARER_PAIRS.map(
            ([label, prefix]) =>
              [label, terminator, `${prefix}${terminator}def-tail`] as const
          )
        )
      )('leaves no tail of the token behind for %s with "%s"', (_label, _terminator, input) => {
        expect(input).toContain('def-tail');

        expect(safeErrorText(new Error(input))).not.toContain('def-tail');
      });

      test.each(TERMINATORS)(
        'redacts the whole token of an "Authorization: Bearer" header to exactly "Authorization: ***" for "%s"',
        terminator => {
          expect(
            safeErrorText(new Error(`Authorization: Bearer abc${terminator}def-tail`))
          ).toBe('Authorization: ***');
        }
      );
    });

    test('a plain bearer token is still replaced with exactly "Bearer ***"', () => {
      expect(safeErrorText(new Error('Bearer abc.def.ghi'))).toBe('Bearer ***');
    });

    test('replaces a bearer token inside a longer message and keeps the rest', () => {
      const result = safeErrorText(
        new Error('upstream rejected Bearer abc.def.ghi for this request')
      );

      expect(result).toBe('upstream rejected Bearer *** for this request');
    });

    test.each([
      ['token=abc', 'token=***'],
      ['password: abc', 'password: ***'],
      ['authorization=abc', 'authorization=***'],
      ['secret=abc', 'secret=***'],
      ['api_key=abc', 'api_key=***'],
      ['credential=abc', 'credential=***'],
      ['TOKEN=abc', 'TOKEN=***'],
      ['Password: abc', 'Password: ***'],
    ])('replaces the value of %s', (input, expected) => {
      expect(safeErrorText(new Error(input))).toBe(expected);
    });

    test('replaces the value of a JSON-style pair and keeps the key', () => {
      const result = safeErrorText(new Error('{"apiKey":"abc"}'));

      expect(result).not.toContain('abc');
      expect(result).toContain('apiKey');
      expect(result).toContain('***');
      expect(result).toBe('{"apiKey":"***"}');
    });

    test('redacts a key=value pair that sits in the middle of a sentence and keeps the rest', () => {
      const result = safeErrorText(
        new Error('call failed token=fake-secret-value-123 after 3 retries')
      );

      expect(result).toBe('call failed token=*** after 3 retries');
    });

    test('redacts a pair that spans a collapsed line break', () => {
      const result = safeErrorText(
        new Error('call failed\ntoken=fake-secret-value-123\nafter 3 retries')
      );

      expect(result).toBe('call failed token=*** after 3 retries');
    });

    test('redacts before truncating, so a secret cut by the bound leaves no readable prefix', () => {
      // 170 filler characters, then a secret that begins at index 178: a bound
      // applied first would cut at 186 and leave "fake-sec" readable.
      const message =
        'a'.repeat(170) + ' token=fake-secret-value-123 ' + 'b'.repeat(300);

      const result = safeErrorText(new Error(message));

      expect(result).toHaveLength(200);
      expect(result.endsWith(MARKER)).toBe(true);
      expect(result).not.toContain('fake');
      expect(result).toContain('token=***');
    });

    describe('authorization schemes other than Bearer', () => {
      test.each([
        ['Basic', 'Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
        ['Digest', 'Authorization: Digest 8f3a91c2d4e5', '8f3a91c2d4e5'],
        ['NTLM', 'Authorization: NTLM TlRMTVNTUAABAAAAB4IIAAAAAAAAAAAAAAAAAAAAAAA', 'TlRMTVNTUAAB'],
        ['Negotiate', 'Authorization: Negotiate YIIGhgYGKwYBBQUCoIIGejCCBnagMDAu', 'YIIGhgYG'],
      ])('%s: the credential is removed and a readable Authorization: prefix stays', (_scheme, input, credentialStart) => {
        expect(input).toContain(credentialStart);

        const result = safeErrorText(new Error(input));

        expect(result).not.toContain(credentialStart);
        expect(result.startsWith('Authorization:')).toBe(true);
      });

      test('the scheme word is only consumed after an authorization key, not on its own', () => {
        expect(safeErrorText(new Error('Basic validation failed'))).toBe(
          'Basic validation failed'
        );
      });
    });

    describe('quoted values', () => {
      test.each([
        ['a double-quoted value with spaces', 'password="a b c" next', 'password="***" next'],
        [
          'a double-quoted value with escaped quotes',
          String.raw`password="a \"b\" c" next`,
          'password="***" next',
        ],
        ['a single-quoted value with spaces', "password='a b c' next", "password='***' next"],
        [
          'a JSON pair followed by another field',
          '{"secret":"s p a c e","code":42}',
          '{"secret":"***","code":42}',
        ],
      ])('%s is removed whole, the quotes are kept and the text after it is intact', (_label, input, expected) => {
        expect(safeErrorText(new Error(input))).toBe(expected);
      });

      test.each([
        ['an unterminated double quote', 'token="abc', ['abc']],
        ['an unterminated single quote with a space', "token='abc def", ['abc', 'def']],
        [
          'an unterminated quote followed by more text',
          'call failed token="abc def and then more text',
          ['abc', 'def', 'then', 'more', 'text'],
        ],
      ])('%s removes everything to the end of the text', (_label, input, removed) => {
        const result = safeErrorText(new Error(input));

        for (const fragment of removed) {
          expect(result).not.toContain(fragment);
        }
        expect(result).toContain('token=');
      });
    });

    // GitHub issue #452. A quote is paired with the NEXT one, so a quote that was opened by a value written over more than
    // one line (its closing quote is on a line that is not in the text, or never came) is paired with the opening quote of
    // the credential that follows it, and that credential's own value was left outside the match and logged as written.
    // A quoted value now ends where another credential's key and separator begin, so every credential is redacted whole.
    describe('an unterminated quote in front of a later credential: the later credential is redacted too', () => {
      test.each([
        ['two lines', 'token="zzz\npassword="S9SECRET"', 'token="***" password="***"'],
        ['two lines, CRLF', 'token="zzz\r\npassword="S9SECRET"', 'token="***" password="***"'],
        ['single quotes', "token='zzz\npassword='S9SECRET'", "token='***' password='***'"],
        // The quote is never closed, so before the change `end` was part of the value as well, and it stays redacted
        // (review CR-001 of PR #518: what the redaction hid before is never shown now). The later value is hidden too.
        ['the later value unquoted', 'token="zzz\npassword=S9SECRET end', 'token="***"'],
        [
          'three lines (the later two are one line each)',
          'api_key="aaa\ntoken="zzz\npassword="S9SECRET"',
          'api_key="***" token="***" password="***"',
        ],
        ['a JSON-style later key', 'token="zzz\n"password":"S9SECRET"', 'token="***" "password":"***"'],
        // `retry` is still inside the unterminated quote: it is part of the first value, not of the second key.
        ['text between the two credentials', 'token="zzz and more\nretry password="S9SECRET"', 'token="***" password="***"'],
      ])('%s', (_label, input, expected) => {
        const result = safeErrorText(input, 1000);

        expect(result).not.toContain('zzz');
        expect(result).not.toContain('S9SECRET');
        expect(result).toBe(expected);
      });

      // The credential written over one line, quote closed, is unchanged by this: nothing after it is swallowed or kept.
      test.each([
        ['a closed quoted value', 'password="a b c" token="d e" end', 'password="***" token="***" end'],
        ['a closed quoted value and a bare key word in prose', 'password="a b" the token was bad', 'password="***" the token was bad'],
      ])('%s keeps the text around it', (_label, input, expected) => {
        expect(safeErrorText(input, 1000)).toBe(expected);
      });

      // A value that itself holds a credential-shaped `key=` is cut where that starts for the later credential, and the
      // whole quoted value is still redacted as it was before (review CR-001 of PR #518): nothing of it is readable,
      // `done` included. The property over generated texts is in safe-error-text-never-reveals-more.test.ts.
      test('a quoted value that holds `token=<x>` inside it is redacted whole', () => {
        const result = safeErrorText('password="my token=ABC123 done" end', 1000);

        expect(result).not.toContain('ABC123');
        expect(result).not.toContain('my');
        expect(result).not.toContain('done');
        expect(result).toBe('password="***" end');
      });

      test.each([
        ['without whitespace', 'a'.repeat(1_048_000)],
        ['made of escapes', String.raw`\"`.repeat(520_000)],
      ])('a 1 MiB quoted value %s does not throw and is redacted', (_label, filler) => {
        const result = safeErrorText(`token="${filler}`, 2_000_000);

        expect(result).toBe('token="***"');
      });

      // CR-003 of PR #518: V8's regexp backtrack stack overflows at about 4 MiB for such a value (measured on node 26),
      // so a text of exactly the bound, the most the redaction ever sees, is four times below it. This test guards the
      // floor, not the factor: it fails only when the overflow falls below 1 MiB, which is exactly when production
      // would throw. A change that shrinks the factor of four without reaching 1 MiB does not fail it; re-measure then.
      test.each([
        ['words', 'x '],
        ['hyphenated runs', 'a-'],
        ['escapes', String.raw`\x`],
      ])('a quoted value of %s that fills the whole 1 MiB bound does not throw', (_label, unit) => {
        const opening = 'password="';
        const filler = unit.repeat(Math.ceil((MAX_TEXT_BEFORE_REDACTION - opening.length) / unit.length));

        expect(safeErrorText(opening + filler, 2_000_000)).toBe('password="***"');
      });

      test('a 1 MiB quoted value with a credential at its end is processed inside 2 seconds and redacted', () => {
        const input = `token="${'a '.repeat(500_000)}\npassword="S9SECRET"`;

        const startedAt = performance.now();
        const result = safeErrorText(input, 2_000_000);
        const elapsedMs = performance.now() - startedAt;

        expect(elapsedMs).toBeLessThan(2_000);
        expect(result).not.toContain('S9SECRET');
      });
    });

    describe('unquoted values end at a delimiter', () => {
      test.each([',', ';', '&', '}', ']', ')'])(
        'a value stops at "%s" and the text after it survives',
        delimiter => {
          const result = safeErrorText(new Error(`token=abc${delimiter}rest`));

          expect(result).toBe(`token=***${delimiter}rest`);
        }
      );
    });

    describe('URL user-info and query edge cases', () => {
      test('an @ inside the password is part of the user-info', () => {
        expect(safeErrorText(new Error('http://u:p@s@host/x'))).toBe(
          'http://***@host/x'
        );
      });

      test.each([
        ['after a path', 'http://host/x?mail=a@b', 'http://host/x?***'],
        ['directly after the host', 'http://host?mail=a@b', 'http://host?***'],
      ])('an @ in the query %s is not taken for user-info: the host stays, the query is masked', (_label, input, expected) => {
        const result = safeErrorText(new Error(input));

        expect(result).toBe(expected);
        expect(result).not.toContain('@');
      });
    });
  });

  describe('inputs that are not an Error', () => {
    test('a plain string is used as the text', () => {
      expect(safeErrorText('plain failure')).toBe('plain failure');
    });

    test('a string goes through the same pipeline: whitespace, redaction and bound', () => {
      expect(safeErrorText('first\nsecond token=fake-secret-value-123')).toBe(
        'first second token=***'
      );
      expect(safeErrorText('s'.repeat(1000))).toHaveLength(200);
    });

    test('an object is converted with String()', () => {
      expect(safeErrorText({ reason: 'nope' })).toBe('[object Object]');
    });

    test('undefined is converted with String()', () => {
      expect(safeErrorText(undefined)).toBe('undefined');
    });

    test('null is converted with String()', () => {
      expect(safeErrorText(null)).toBe('null');
    });

    test('a number is converted with String()', () => {
      expect(safeErrorText(42)).toBe('42');
    });
  });

  describe('values that cannot be converted to a string', () => {
    const PLACEHOLDER = '[unprintable error]';

    test('an object without a prototype gives the fixed placeholder instead of throwing', () => {
      const unprintable = Object.create(null);

      expect(() => safeErrorText(unprintable)).not.toThrow();
      expect(safeErrorText(unprintable)).toBe(PLACEHOLDER);
    });

    test('an object whose toString throws gives the fixed placeholder instead of throwing', () => {
      const unprintable = {
        toString(): string {
          throw new Error('toString exploded');
        },
      };

      expect(() => safeErrorText(unprintable)).not.toThrow();
      expect(safeErrorText(unprintable)).toBe(PLACEHOLDER);
    });

    test('the placeholder is returned whole even when maxLength is smaller than it', () => {
      expect(safeErrorText(Object.create(null), 5)).toBe(PLACEHOLDER);
    });
  });

  // A loose upper bound, not a benchmark: a rule with a nested quantifier
  // around the credential words takes minutes on a run of word characters.
  describe('linear time on a very long input', () => {
    test.each([
      ['a run of credential words', 'token'.repeat(40_000)],
      ['a long run of hyphenated words', 'a-'.repeat(100_000)],
      ['a URL with no user-info', `http://${'a'.repeat(200_000)}`],
    ])('%s (200,000 characters) is processed well inside 2 seconds', (_label, text) => {
      expect(text.length).toBeGreaterThanOrEqual(200_000);

      const startedAt = performance.now();
      const result = safeErrorText(new Error(text));
      const elapsedMs = performance.now() - startedAt;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(result).toHaveLength(200);
    });
  });

  describe('Error subclasses', () => {
    test('uses the message of an Error subclass, not its name', () => {
      class PluginLikeError extends Error {
        constructor(message: string) {
          super(message);
          this.name = 'PluginLikeError';
        }
      }

      expect(safeErrorText(new PluginLikeError('Plugin returned HTTP 502'))).toBe(
        'Plugin returned HTTP 502'
      );
    });

    test('an Error with an empty message gives an empty string', () => {
      expect(safeErrorText(new Error(''))).toBe('');
    });
  });
});
