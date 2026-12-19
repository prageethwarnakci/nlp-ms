/**
 * Unit Tests: safeErrorText never reveals text that the redaction on main hid
 *
 * GitHub issue #452, review CR-001 of PR #518. The fix that ends a quoted credential value in front of the next
 * credential must only ADD redaction: every secret word that the redaction before the change hid stays hidden. The
 * reference below is the redaction of `origin/main` before the change (the pipeline of `src/core/safe-error-text.ts`
 * with the quoted value paired with the NEXT quote), copied here on purpose so the property is checked against what
 * was shipped, not against the code under test.
 *
 * Every secret in this file is a fake marker (`Zq<n>x`), and none holds a credential word.
 */

import { describe, test, expect } from 'vitest';
import { safeErrorText } from '../../../src/core/safe-error-text';

const CREDENTIAL_KEY = 'token|secret|passw(?:or)?d|api[-_]?key|authorization|credential';
const AUTH_SCHEME = 'Bearer|Basic|Digest|NTLM|Negotiate';
const REFERENCE_BEARER = /\b(Bearer)\s+[^\s"']+/gi;
const REFERENCE_USER_INFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"']*@/gi;
const REFERENCE_QUERY = /\?[^\s"']+/g;
const REFERENCE_KEY_VALUE = new RegExp(
  String.raw`(?<![\w-])(?=[\w-]*?(?:${CREDENTIAL_KEY}))([\w-]+["']?\s*[=:]\s*)` +
    String.raw`(?:"(?:[^"\\]|\\.?)*(?:"|$)|'(?:[^'\\]|\\.?)*(?:'|$)|(?:(?:${AUTH_SCHEME})\s+)?[^\s"',;&}\])]+)`,
  'gi'
);

function redactedBeforeTheChange(input: string): string {
  return input
    .replace(/\s+/g, ' ')
    .trim()
    .replace(REFERENCE_BEARER, '$1 ***')
    .replace(REFERENCE_USER_INFO, '$1***@')
    .replace(REFERENCE_QUERY, '?***')
    .replace(REFERENCE_KEY_VALUE, (match: string, prefix: string) => {
      const quote = match.charAt(prefix.length);
      return quote === '"' || quote === "'" ? `${prefix}${quote}***${quote}` : `${prefix}***`;
    });
}

/** The markers of `input` that the redaction before the change hid and the current redaction shows. */
function revealedMarkers(input: string): string[] {
  const before = redactedBeforeTheChange(input);
  const after = safeErrorText(input, 2_000_000);
  return (input.match(/Zq\d+x/g) ?? []).filter((marker) => !before.includes(marker) && after.includes(marker));
}

describe('safeErrorText: what the redaction hid before the change stays hidden', () => {
  // The five inputs of review CR-001, plus the unterminated shapes of the same kind. Each secret word is a marker.
  test.each([
    ['a token key inside a quoted value', 'password="Zq1x token=Zq2x Zq3x" end'],
    ['a passphrase around a token key', 'password="Zq1x Zq2x token=Zq3x Zq4x Zq5x" ok'],
    ['a colon key inside a quoted value', 'password="Zq1x Zq2x secret: Zq3x Zq4x Zq5x" x'],
    ['an unterminated quote with an api-key inside', 'password="Zq1x Zq2x api-key=Zq3x Zq4x'],
    ['an authorization value with a token key', 'authorization="Bearer Zq1x Zq2x token=Zq3x Zq4x Zq5x"'],
    ['single quotes', "password='Zq1x token=Zq2x Zq3x' end"],
    ['two nested keys', 'password="Zq1x token=Zq2x Zq3x secret=Zq4x Zq5x" end'],
  ])('%s', (_label, input) => {
    expect(revealedMarkers(input)).toEqual([]);
    expect(safeErrorText(input, 1000)).not.toMatch(/Zq\d+x/);
  });

  // What the change is for stays fixed: the later credential after an open quote.
  test('a later credential after an open quote is still redacted', () => {
    const result = safeErrorText('token="Zq1x\npassword="Zq2x"', 1000);

    expect(result).toBe('token="***" password="***"');
  });

  // The output is deterministic and the result of the review's first example is the redaction from before the change.
  test('a quoted value holding `token=<x>` is redacted as a whole, as before the change', () => {
    expect(safeErrorText('password="my token=ABC done" end', 1000)).toBe('password="***" end');
  });

  test('an unterminated quote that holds a credential key is redacted to the end of the text, as before the change', () => {
    expect(safeErrorText('password="my pass phrase api-key=abc def', 1000)).toBe('password="***"');
  });

  // CR-006 of PR #518, the accepted exception. The property below cannot see it by construction: its markers hold no
  // credential word, and the text that is shown here is a run of word characters that HOLDS one (`hunter2_token`) in the
  // key position of the rule. The redaction is the union of two readings, and where the current spans cover the whole
  // pairing of before, the key of a credential that starts after whitespace inside a quoted value is written back as is;
  // that key is the whole `[\w-]+` run, so text stuck to the credential word is shown. Main gave `password="***"`. This
  // is kept on purpose, so that `token="zzz\npassword="S"` stays `token="***" password="***"`; pinning the exact output
  // makes a later change to it deliberate.
  test('text stuck to a credential word inside an old quoted value is shown, the value after it is not', () => {
    const result = safeErrorText('password="abc hunter2_token: xyz"', 1000);

    expect(result).toBe('password="***" hunter2_token: ***"');
    expect(redactedBeforeTheChange('password="abc hunter2_token: xyz"')).toBe('password="***"');
  });

  describe('over a generated corpus', () => {
    // A small deterministic generator (mulberry32), so a failure names a reproducible input.
    function random(seed: number): () => number {
      let state = seed;
      return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    const KEYS = ['token=', 'password:', 'secret=', 'api-key=', 'authorization=', 'credential:', '"token":', "'secret':"];
    const PIECES = ['"', "'", '"', ' ', ' ', '\n', ',', '\\"', 'plain', 'x'];

    function generate(next: () => number): string {
      const pick = <T,>(items: T[]): T => items[Math.floor(next() * items.length)];
      let counter = 0;
      let text = '';
      const length = 3 + Math.floor(next() * 12);
      for (let i = 0; i < length; i++) {
        const roll = next();
        if (roll < 0.35) {
          text += `Zq${++counter}x`;
        } else if (roll < 0.6) {
          // A key always follows a separator, as a key is a word of its own; a quote may stand in front of it.
          text += `${pick([' ', '\n', ' "', " '"])}${pick(KEYS)}`;
        } else {
          text += pick(PIECES);
        }
        text += next() < 0.7 ? ' ' : '';
      }
      return text;
    }

    test('20,000 generated texts: no marker that was hidden before is shown now', () => {
      const next = random(452);
      const failures: string[] = [];

      for (let i = 0; i < 20_000 && failures.length < 5; i++) {
        const input = generate(next);
        const revealed = revealedMarkers(input);
        if (revealed.length > 0) {
          failures.push(`${JSON.stringify(input)} reveals ${revealed.join(',')}: ${safeErrorText(input, 1000)}`);
        }
      }

      expect(failures).toEqual([]);
    });
  });
});
