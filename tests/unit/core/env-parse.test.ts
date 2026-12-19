/**
 * Unit tests for the shared env-var parse helpers in src/core/env-parse.ts.
 *
 * These are consumed by knowledge content validation / similarity
 * deduplication (src/interfaces/rest-api.ts) and by tracing configuration
 * (src/core/tracing/config.ts). They guard against malformed Helm-injected
 * values silently changing behavior (e.g. a bad threshold disabling dedup),
 * and against the boolean vocabulary drifting apart again between the two
 * consumers now that only one implementation exists.
 */

import { describe, test, expect, afterEach } from 'vitest';
import { parseBooleanEnv, parsePositiveIntEnv, parseUnitIntervalEnv } from '../../../src/core/env-parse.js';
import { loadTracingConfig } from '../../../src/core/tracing/config.js';

describe('parsePositiveIntEnv', () => {
  test('parses a valid positive integer', () => {
    expect(parsePositiveIntEnv('5000', 50)).toBe(5000);
  });

  test('falls back when undefined / empty', () => {
    expect(parsePositiveIntEnv(undefined, 50)).toBe(50);
    expect(parsePositiveIntEnv('', 50)).toBe(50);
  });

  test('falls back on non-numeric or non-positive values', () => {
    expect(parsePositiveIntEnv('abc', 50)).toBe(50);
    expect(parsePositiveIntEnv('0', 50)).toBe(50);
    expect(parsePositiveIntEnv('-10', 50)).toBe(50);
  });

  test('falls back on partial/unit values instead of silently truncating', () => {
    // parseInt('10m') would return 10 — a realistic Helm mistake (confusing it
    // with proxy-body-size). Strict parsing rejects it.
    expect(parsePositiveIntEnv('10m', 50)).toBe(50);
    expect(parsePositiveIntEnv('5000abc', 50)).toBe(50);
    expect(parsePositiveIntEnv('5000.5', 50)).toBe(50);
  });
});

describe('parseUnitIntervalEnv', () => {
  test('parses a valid [0,1] float', () => {
    expect(parseUnitIntervalEnv('0.85', 0.9)).toBe(0.85);
    expect(parseUnitIntervalEnv('0', 0.9)).toBe(0);
    expect(parseUnitIntervalEnv('1', 0.9)).toBe(1);
  });

  test('falls back when undefined / empty', () => {
    expect(parseUnitIntervalEnv(undefined, 0.9)).toBe(0.9);
    expect(parseUnitIntervalEnv('', 0.9)).toBe(0.9);
  });

  test('falls back on malformed value instead of yielding NaN/0 (would break dedup)', () => {
    // NaN > score is always false (dedup off); '0,90' via parseFloat would be 0
    // (dedup over-triggers). Strict parsing rejects both -> safe fallback.
    expect(parseUnitIntervalEnv('abc', 0.9)).toBe(0.9);
    expect(parseUnitIntervalEnv('0,90', 0.9)).toBe(0.9);
  });

  test('falls back on out-of-range values', () => {
    expect(parseUnitIntervalEnv('1.5', 0.9)).toBe(0.9);
    expect(parseUnitIntervalEnv('-0.1', 0.9)).toBe(0.9);
  });
});

describe('parseBooleanEnv', () => {
  test('accepts the documented true spellings', () => {
    for (const v of ['true', 'TRUE', 'True', ' true ', '1', 'yes', 'YES']) {
      expect(parseBooleanEnv(v, false), `"${v}" should parse as true`).toBe(true);
    }
  });

  test('accepts the documented false spellings', () => {
    for (const v of ['false', 'FALSE', 'False', ' false ', '0', 'no', 'NO']) {
      expect(parseBooleanEnv(v, true), `"${v}" should parse as false`).toBe(false);
    }
  });

  test('falls back when undefined / empty', () => {
    expect(parseBooleanEnv(undefined, true)).toBe(true);
    expect(parseBooleanEnv(undefined, false)).toBe(false);
    expect(parseBooleanEnv('', true)).toBe(true);
    expect(parseBooleanEnv('   ', true)).toBe(true);
  });

  test('falls back on an unrecognized value rather than guessing', () => {
    // An operator typo must not flip a toggle to the opposite of its default.
    expect(parseBooleanEnv('disabled', true)).toBe(true);
    expect(parseBooleanEnv('off', true)).toBe(true);
    expect(parseBooleanEnv('2', false)).toBe(false);
  });

  test('KNOWLEDGE_DEDUPLICATION_ENABLED disables dedup for any casing of "false"', () => {
    // The audit finding: only the exact lowercase 'false' used to disable it,
    // so an operator setting FALSE/False/0 silently kept dedup on.
    for (const v of ['false', 'FALSE', 'False', '0', 'no']) {
      expect(parseBooleanEnv(v, true), `KNOWLEDGE_DEDUPLICATION_ENABLED=${v}`).toBe(false);
    }
    // Unset stays enabled — dedup is on by default.
    expect(parseBooleanEnv(undefined, true)).toBe(true);
  });
});

/**
 * Centralization guard: tracing used to carry its own private copy of the
 * boolean vocabulary. Both consumers must now agree, including on the
 * whitespace tolerance the shared helper provides — a Helm value rendered
 * with a stray newline/space is the realistic way the two used to diverge.
 */
describe('tracing config uses the shared boolean parser', () => {
  const saved = new Map<string, string | undefined>();

  const setEnv = (name: string, value: string | undefined) => {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  afterEach(() => {
    for (const name of saved.keys()) {
      const original = saved.get(name);
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    }
    saved.clear();
  });

  test('enabled honours every true spelling, including surrounding whitespace', () => {
    for (const v of ['true', 'TRUE', ' true ', '1', 'yes']) {
      setEnv('OTEL_TRACING_ENABLED', v);
      expect(loadTracingConfig().enabled, `OTEL_TRACING_ENABLED=${v}`).toBe(true);
    }
  });

  test('enabled stays false for false spellings, unset and typos', () => {
    for (const v of ['false', 'FALSE', ' false ', '0', 'no', 'off', undefined]) {
      setEnv('OTEL_TRACING_ENABLED', v);
      expect(loadTracingConfig().enabled, `OTEL_TRACING_ENABLED=${v}`).toBe(false);
    }
  });

  test('debug honours the same vocabulary', () => {
    setEnv('OTEL_TRACING_ENABLED', 'false');
    for (const v of [' TRUE ', '1', 'yes']) {
      setEnv('OTEL_DEBUG', v);
      expect(loadTracingConfig().debug, `OTEL_DEBUG=${v}`).toBe(true);
    }
    for (const v of ['false', '0', 'off', undefined]) {
      setEnv('OTEL_DEBUG', v);
      expect(loadTracingConfig().debug, `OTEL_DEBUG=${v}`).toBe(false);
    }
  });
});
