/**
 * Unit Tests: boundAiText
 *
 * OpenSpec change bound-ai-text-in-resolve-intent (issue #239), spec `bounded-ai-text`, requirement
 * "AI-written text is bounded by one shared rule with two named bounds", and design D1 and D3.
 *
 * Contract pinned here:
 * - two named bounds: MAX_AI_TEXT_LENGTH = 500 (messages) and MAX_AI_IDENTIFIER_LENGTH = 64 (reason, code,
 *   service-type names). The numbers are written out in this file on purpose: a test that read the
 *   production constant for its own expectation could not catch a change to it;
 * - text mode (the default) is safeErrorText(value, max): one line, trimmed, credential-shaped content
 *   redacted, and a value longer than the bound is cut so that the WHOLE result, `...(truncated)` marker
 *   included, is at most the bound;
 * - identifier mode (`{ normalize: false }`) only cuts a value longer than the bound, to exactly the bound:
 *   no trim, no whitespace collapse, no redaction, no marker. A reason is compared by exact string equality
 *   in eight places (design D3), so rewriting one (trimming `" AI_ONLY_UNCORROBORATED"`) would forge a
 *   service-owned reason;
 * - a value of any type is accepted, nothing throws, and a value that cannot be converted to a string gives
 *   the placeholder safeErrorText already uses;
 * - hazard A guard: the identifier bound is greater than the length of every reason the service writes, so
 *   a value cut to the bound can never equal one;
 * - a 1 MB hostile value finishes, and so does a 9 MiB credential-shaped one (the input is cut to 1 MiB before it
 *   is redacted, and a result cut that way still ends with the marker: design D1 "Pre-cut", audit finding A-001);
 * - the guard also reads every `reason: 'UPPER_SNAKE'` literal in src/ (review finding R-002).
 *
 * Every secret in this file is a fake.
 */

import { describe, test, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  boundAiText,
  MAX_AI_IDENTIFIER_LENGTH,
  MAX_AI_TEXT_LENGTH,
  MAX_TEXT_BEFORE_REDACTION,
  safeErrorText,
} from '../../../src/core/safe-error-text.js';
import { POST_MERGE_WARNING_REASONS, SERVICE_OWNED_WARNING_REASONS } from '../../../src/tools/intent-reasoning-summary.js';

const MARKER = '...(truncated)';
const IDENTIFIER = { normalize: false } as const;
const MIB = 1024 * 1024;

/**
 * Every `reason: 'UPPER_SNAKE'` literal in a `.ts` file under `src/`, with the file that holds it (design D3 and
 * Risks, review finding R-002). The guard below used to know only the service-owned warning reasons; the service
 * writes other reasons too (operation-dispatcher.ts has `CONDITIONAL_DRY_RUN_NEEDS_ETAG_FETCH`, 36 characters), so
 * the guard reads the source and a longer literal added later fails it instead of silently weakening D3.
 */
function reasonLiteralsInSrc(): Map<string, string> {
  const root = fileURLToPath(new URL('../../../src', import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []
    );
  const found = new Map<string, string>();
  for (const file of files(root)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/\breason:\s*(['"])([A-Z][A-Z0-9_]*)\1/g)) {
      if (!found.has(match[2])) found.set(match[2], file.slice(root.length + 1));
    }
  }
  return found;
}

/** The reasons the service writes into an AI failure (errors[]), written out here on purpose. */
const SERVICE_WRITTEN_ERROR_REASONS = [
  'PARSE_FAILURE',
  'INCOMPLETE_AI_RESPONSE',
  'RESOLUTION_FAILED',
  'CONFIDENCE_TOO_LOW',
  'LOCATION_NOT_PROVIDED',
  'SPEC_NOT_FOUND',
  'KB_UNAVAILABLE',
] as const;

describe('the two named bounds', () => {
  test('the text bound is 500 and the identifier bound is 64', () => {
    expect(MAX_AI_TEXT_LENGTH).toBe(500);
    expect(MAX_AI_IDENTIFIER_LENGTH).toBe(64);
  });

  // Hazard A (design D3): a value cut to the identifier bound must never equal a reason the service owns.
  test('guard: the identifier bound is greater than the length of every reason the service writes', () => {
    const owned = [
      ...SERVICE_OWNED_WARNING_REASONS,
      ...POST_MERGE_WARNING_REASONS,
      ...SERVICE_WRITTEN_ERROR_REASONS,
      // Widened (R-002): every reason literal anywhere in src/, not only the lists above.
      ...reasonLiteralsInSrc().keys(),
    ];

    expect(owned.length).toBeGreaterThan(0);
    for (const reason of owned) {
      expect(reason.length, `${reason} must be shorter than the identifier bound`).toBeLessThan(MAX_AI_IDENTIFIER_LENGTH);
    }
  });

  test('the src/ scan reaches the reason literals (a guard that found nothing would pass for nothing)', () => {
    const literals = reasonLiteralsInSrc();

    expect(literals.size).toBeGreaterThanOrEqual(30);
    expect(literals.get('CONDITIONAL_DRY_RUN_NEEDS_ETAG_FETCH')).toMatch(/operation-dispatcher\.ts$/);
    expect(literals.has('DOMAIN_AMBIGUITY_DIVERGENCE')).toBe(true);
    // The longest literal today is 36 characters, so the scan sees at least that; the bound is 64.
    expect(Math.max(...[...literals.keys()].map((name) => name.length))).toBeGreaterThanOrEqual(36);
  });

  test('the pre-redaction cut is 1 MiB (1_048_576 characters)', () => {
    expect(MAX_TEXT_BEFORE_REDACTION).toBe(1_048_576);
  });
});

describe('boundAiText as text (the default)', () => {
  describe('Positive Cases', () => {
    test('text within the bound is returned whole', () => {
      const message = "AI semantically reasoned 'laodbanse' to 'load balancer'.";

      expect(boundAiText(message, MAX_AI_TEXT_LENGTH)).toBe(message);
    });

    test('text of exactly the bound is returned whole, without the marker', () => {
      const exact = 'a'.repeat(MAX_AI_TEXT_LENGTH);

      expect(boundAiText(exact, MAX_AI_TEXT_LENGTH)).toBe(exact);
    });

    test('is safeErrorText with the given bound, and an explicit { normalize: true } is the same thing', () => {
      const raw = `first line\n${'word '.repeat(300)}Authorization: Bearer abc123`;

      expect(boundAiText(raw, 80)).toBe(safeErrorText(raw, 80));
      expect(boundAiText(raw, 80, { normalize: true })).toBe(safeErrorText(raw, 80));
    });
  });

  describe('Negative Cases: over-long and hostile text', () => {
    test('a 5000-character multi-line value comes back as one line of at most 500 characters ending with the marker', () => {
      const raw = 'a line of AI text\n'.repeat(300).slice(0, 5000);
      expect(raw).toHaveLength(5000);

      const bounded = boundAiText(raw, MAX_AI_TEXT_LENGTH);

      expect(bounded.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
      expect(bounded).not.toMatch(/[\r\n\t]/);
      expect(bounded.endsWith(MARKER)).toBe(true);
    });

    test('the whole result, marker included, is at most the bound, and one character over the bound is cut', () => {
      const bounded = boundAiText('b'.repeat(MAX_AI_TEXT_LENGTH + 1), MAX_AI_TEXT_LENGTH);

      expect(bounded).toHaveLength(MAX_AI_TEXT_LENGTH);
      expect(bounded.endsWith(MARKER)).toBe(true);
      expect(bounded.startsWith('b'.repeat(MAX_AI_TEXT_LENGTH - MARKER.length))).toBe(true);
    });

    test('a credential-shaped value is redacted: Bearer abc123 does not survive', () => {
      const bounded = boundAiText('Authorization: Bearer abc123 was echoed', MAX_AI_TEXT_LENGTH);

      expect(bounded).not.toContain('abc123');
      expect(bounded).toContain('***');
    });

    test('a credential cut in half by the bound leaves no readable prefix (redaction runs before the cut)', () => {
      const raw = `${'x'.repeat(30)} password=supersecretvalue12345`;

      const bounded = boundAiText(raw, 50);

      expect(bounded).not.toContain('supersecret');
    });
  });
});

describe('boundAiText as an identifier ({ normalize: false })', () => {
  describe('Positive Cases', () => {
    test('a value of exactly the bound is returned unchanged', () => {
      const exact = 'R'.repeat(MAX_AI_IDENTIFIER_LENGTH);

      expect(boundAiText(exact, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe(exact);
    });

    test('a short value is returned unchanged', () => {
      expect(boundAiText('AI_SEMANTICALLY_REASONED', MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe('AI_SEMANTICALLY_REASONED');
    });

    test('a value with a leading space is returned exactly as given, leading space included (hazard A)', () => {
      expect(boundAiText(' AI_ONLY_UNCORROBORATED', MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe(' AI_ONLY_UNCORROBORATED');
    });

    test('a trailing space, an inner double space, a newline and a tab are not touched', () => {
      for (const value of ['LOCATION_NOT_GROUNDED ', 'A  B', 'A\nB', 'A\tB', '\n']) {
        expect(boundAiText(value, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe(value);
      }
    });

    test('a credential-shaped identifier within the bound is not redacted', () => {
      expect(boundAiText('Bearer abc123', MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe('Bearer abc123');
    });
  });

  describe('Negative Cases', () => {
    test('a 200-character value is cut to exactly 64 characters, with no marker', () => {
      const raw = `${'0123456789'.repeat(20)}`;

      const cut = boundAiText(raw, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER);

      expect(cut).toHaveLength(64);
      expect(cut).toBe(raw.slice(0, 64));
      expect(cut).not.toContain('truncated');
    });

    test('a value one character over the bound is cut by exactly one character', () => {
      const cut = boundAiText('Q'.repeat(MAX_AI_IDENTIFIER_LENGTH + 1), MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER);

      expect(cut).toBe('Q'.repeat(MAX_AI_IDENTIFIER_LENGTH));
    });

    // Hazard A: the name followed by padding is cut, never trimmed back to the name.
    test('a service-owned name followed by 200 spaces is cut to 64 characters and is not equal to the name', () => {
      const cut = boundAiText(`AI_ONLY_UNCORROBORATED${' '.repeat(200)}`, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER);

      expect(cut).toHaveLength(64);
      expect(cut).not.toBe('AI_ONLY_UNCORROBORATED');
      expect(SERVICE_OWNED_WARNING_REASONS.has(cut)).toBe(false);
    });

    test('no cut value is ever a reason the service owns, whatever the service-owned reason it started from', () => {
      for (const reason of SERVICE_OWNED_WARNING_REASONS) {
        for (const padded of [`${reason}${' '.repeat(200)}`, `${' '.repeat(200)}${reason}`, `${reason}\n${'z'.repeat(200)}`]) {
          const cut = boundAiText(padded, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER);

          expect(SERVICE_OWNED_WARNING_REASONS.has(cut), `${JSON.stringify(cut)} must not equal a service-owned reason`).toBe(false);
          expect(POST_MERGE_WARNING_REASONS.has(cut)).toBe(false);
        }
      }
    });
  });
});

describe('a value that is not text', () => {
  const hostileToString = {
    toString(): string {
      throw new Error('toString exploded');
    },
  };
  const noPrototype = Object.create(null) as object;

  const VALUES: Array<[string, unknown]> = [
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object whose toString throws', hostileToString],
    ['an object with no prototype', noPrototype],
    ['an Error with a long message', new Error('e'.repeat(5000))],
  ];

  describe.each([
    ['text mode', undefined],
    ['identifier mode', IDENTIFIER],
  ] as const)('in %s', (_mode, options) => {
    test.each(VALUES)('%s: returns a string and does not throw', (_label, value) => {
      let result: unknown;
      expect(() => {
        result = boundAiText(value, MAX_AI_IDENTIFIER_LENGTH, options);
      }).not.toThrow();
      expect(typeof result).toBe('string');
      expect((result as string).length).toBeLessThanOrEqual(MAX_AI_IDENTIFIER_LENGTH);
    });

    test('a value that cannot be converted to a string gives the placeholder safeErrorText uses', () => {
      expect(boundAiText(hostileToString, MAX_AI_TEXT_LENGTH, options)).toBe(safeErrorText(hostileToString));
      expect(boundAiText(noPrototype, MAX_AI_TEXT_LENGTH, options)).toBe('[unprintable error]');
    });
  });

  test('a number is converted the way safeErrorText converts it', () => {
    expect(boundAiText(42, MAX_AI_IDENTIFIER_LENGTH)).toBe('42');
    expect(boundAiText(42, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe('42');
  });
});

// Cost (design Risks): the helper runs its regexes over the whole string before it cuts, so a very large
// string costs time. The patterns are linear by construction; these only have to finish (the vitest
// timeout is the failure), and the result still honours the bound.
describe('a 1 MB hostile value finishes', () => {
  const MEGABYTE = 1024 * 1024;
  const HOSTILE: Array<[string, string]> = [
    ['a long run of word characters', 'a'.repeat(MEGABYTE)],
    ['a long run of word characters that contains a credential word', 'token'.repeat(MEGABYTE / 5)],
    ['an unterminated quote after a credential key', `password="${'x'.repeat(MEGABYTE)}`],
    ['an unterminated single quote after a credential key', `{"api_key": '${'y\\'.repeat(MEGABYTE / 2)}`],
    ['a long run of whitespace', ' '.repeat(MEGABYTE)],
    ['a long run of whitespace between two words', `start${' \n\t'.repeat(MEGABYTE / 3)}end`],
    ['a long run of query characters', `?${'q'.repeat(MEGABYTE)}`],
    ['a long scheme-like run', `${'a'.repeat(MEGABYTE / 2)}://${'b'.repeat(MEGABYTE / 2)}`],
  ];

  test.each(HOSTILE)('%s, as text', (_label, value) => {
    const bounded = boundAiText(value, MAX_AI_TEXT_LENGTH);

    expect(bounded.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
  });

  test.each(HOSTILE)('%s, as an identifier', (_label, value) => {
    expect(boundAiText(value, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toHaveLength(Math.min(value.length, MAX_AI_IDENTIFIER_LENGTH));
  });
});

// ── Pre-cut (design D1 "Pre-cut, so that never throws is true", audit finding A-001) ─────────────────────────
//
// Redaction runs before truncation, so its regexes see the whole input. They are linear, but V8's backtrack stack
// overflows (`RangeError: Maximum call stack size exceeded`) on a quoted credential value of about 8 MiB. The call
// sites of this change are outside any `try`, so the helper itself cuts its input to 1 MiB before it collapses
// whitespace and redacts, and a result cut that way still ends with the marker.
describe('the input is cut to 1 MiB before it is redacted (pre-cut)', () => {
  const NINE_MIB = 9 * MIB;
  /** No run of 20 `a` survives in any result below: the secret value is `a` only. */
  const LONG_RUN_OF_A = /a{20}/;

  describe('a very large credential-shaped value does not throw and is still redacted', () => {
    // bounded-ai-text: "A very large value does not throw and is still redacted".
    test('token=" followed by 9 MiB of a: does not throw, is one short redacted line, ends with the marker, holds no long run of a', () => {
      const value = `token="${'a'.repeat(NINE_MIB)}`;

      let bounded = '';
      expect(() => {
        bounded = boundAiText(value, MAX_AI_TEXT_LENGTH);
      }).not.toThrow();

      expect(bounded.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
      expect(bounded.endsWith(MARKER)).toBe(true);
      expect(bounded).not.toMatch(LONG_RUN_OF_A);
      // Redacted, and the cut text that was left is short, so the marker is added to it, not cut into it.
      expect(bounded).toBe(`token="***"${MARKER}`);
    });

    test('3 MiB of provider text, then {"api_key":" and 9 MiB of a: does not throw, at most 500 characters, ends with the marker, no long run of a', () => {
      const prefix = 'Error during investigation: '.repeat(Math.ceil((3 * MIB) / 28)).slice(0, 3 * MIB);
      const value = `${prefix}{"api_key":"${'a'.repeat(NINE_MIB)}`;

      let bounded = '';
      expect(() => {
        bounded = boundAiText(value, MAX_AI_TEXT_LENGTH);
      }).not.toThrow();

      expect(bounded.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
      expect(bounded.endsWith(MARKER)).toBe(true);
      expect(bounded.startsWith('Error during investigation: ')).toBe(true);
      expect(bounded).not.toMatch(LONG_RUN_OF_A);
    });

    test('a credential that starts in the first 500 characters is still redacted when 9 MiB of its value follow', () => {
      const value = `Error during investigation: ${'x'.repeat(300)} {"api_key":"${'a'.repeat(NINE_MIB)}`;

      const bounded = boundAiText(value, MAX_AI_TEXT_LENGTH);

      expect(bounded).toContain('"api_key":"***"');
      expect(bounded.endsWith(MARKER)).toBe(true);
      expect(bounded.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
      expect(bounded).not.toMatch(LONG_RUN_OF_A);
    });

    test('an Error carrying the 9 MiB credential-shaped message is bounded the same way, through boundAiText and through safeErrorText', () => {
      const error = new Error(`token="${'a'.repeat(NINE_MIB)}`);

      expect(boundAiText(error, MAX_AI_TEXT_LENGTH)).toBe(`token="***"${MARKER}`);
      expect(safeErrorText(error)).toBe(`token="***"${MARKER}`);
    });

    test('a 9 MiB single-quoted, bare or Authorization-header credential value is bounded and does not throw either', () => {
      for (const value of [`password='${'a'.repeat(NINE_MIB)}`, `api_key=${'a'.repeat(NINE_MIB)}`, `Authorization: ${'a'.repeat(NINE_MIB)}`]) {
        const bounded = boundAiText(value, MAX_AI_TEXT_LENGTH);

        expect(bounded.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
        expect(bounded.endsWith(MARKER)).toBe(true);
        expect(bounded).not.toMatch(LONG_RUN_OF_A);
      }
    });
  });

  describe('the edge of the cut', () => {
    // 1 MiB exactly is not cut, so nothing was dropped and no marker is added: only the whitespace collapse shortens it.
    test('input of exactly 1 MiB is not cut: the result is whole, with no marker', () => {
      const exactly = `ok${' '.repeat(MIB - 3)}x`;
      expect(exactly).toHaveLength(MIB);

      expect(boundAiText(exactly, MAX_AI_TEXT_LENGTH)).toBe('ok x');
    });

    // One character more and the last one is dropped: the text left is short, and the result still says it was cut.
    test('input of 1 MiB + 1 loses its last character, and the result ends with the marker although the text left is short', () => {
      const over = `ok${' '.repeat(MIB - 2)}x`;
      expect(over).toHaveLength(MIB + 1);

      expect(boundAiText(over, MAX_AI_TEXT_LENGTH)).toBe(`ok${MARKER}`);
    });

    test('a long run of whitespace after short text: the marker follows the text, even though collapse leaves it short', () => {
      expect(boundAiText(`short text${' '.repeat(2 * MIB)}`, MAX_AI_TEXT_LENGTH)).toBe(`short text${MARKER}`);
      expect(boundAiText(`short text${' \n\t'.repeat(MIB)}`, MAX_AI_TEXT_LENGTH)).toBe(`short text${MARKER}`);
    });

    test('text left after the cut that is too long to take the marker is cut to fit: exactly 500 characters, the marker last', () => {
      // 490 characters, then whitespace to the cut: 490 + the 14-character marker is 504, over the bound of 500.
      const value = `${'b'.repeat(490)}${' '.repeat(MIB)}c`;

      const bounded = boundAiText(value, MAX_AI_TEXT_LENGTH);

      expect(bounded).toHaveLength(MAX_AI_TEXT_LENGTH);
      expect(bounded).toBe(`${'b'.repeat(MAX_AI_TEXT_LENGTH - MARKER.length)}${MARKER}`);
    });

    test('a bound with no room for the marker still honours the bound after the cut', () => {
      const bounded = boundAiText('a'.repeat(MIB + 1), 10);

      expect(bounded.length).toBeLessThanOrEqual(10);
    });

    test('text that was not cut keeps the rule it had: text of 1 MiB that collapses to a short value is returned whole', () => {
      expect(boundAiText(`${' '.repeat(MIB - 5)}hello`, MAX_AI_TEXT_LENGTH)).toBe('hello');
      expect(boundAiText('no cut here', MAX_AI_TEXT_LENGTH)).toBe('no cut here');
    });
  });

  describe('identifier mode is unaffected', () => {
    test('a 9 MiB credential-shaped value is cut to exactly 64 characters, as written, with no marker and no redaction', () => {
      const value = `token="${'a'.repeat(NINE_MIB)}`;

      let cut = '';
      expect(() => {
        cut = boundAiText(value, MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER);
      }).not.toThrow();

      expect(cut).toBe(value.slice(0, MAX_AI_IDENTIFIER_LENGTH));
      expect(cut).not.toContain('***');
      expect(cut).not.toContain('truncated');
    });

    test('a value of 1 MiB + 1 whitespace characters is still cut to 64 as written, not collapsed', () => {
      expect(boundAiText(' '.repeat(MIB + 1), MAX_AI_IDENTIFIER_LENGTH, IDENTIFIER)).toBe(' '.repeat(MAX_AI_IDENTIFIER_LENGTH));
    });
  });
});
