/**
 * KB ↔ code drift check for domain priority ranking.
 *
 * `getDomainPriorityRank` turns a domain's KB-declared `defaults.priority`
 * word into the numeric rank used to break ties when several domains match an
 * intent with equal confidence. The vocabulary of priority words lives in the
 * KB (`nlp-kb/<domain>/resolution-config.md`), the ranking lives in code —
 * two halves of one vocabulary that can silently drift apart: a KB that starts
 * declaring `urgent` or `medium` without a matching code update lands on the
 * unknown-value fallback and ranks the same as `standard`, with nothing
 * failing.
 *
 * Same shape as tests/unit/tools/operation-catalogue-spec-drift.test.ts: read
 * the real config data, assert the code that consumes it covers all of it, so
 * drift fails loudly here instead of quietly at runtime.
 */

import { describe, expect, test, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import type { Logger } from '../../../src/core/error-handling.js';
import {
  DOMAIN_PRIORITY_RANKS,
  UNKNOWN_DOMAIN_PRIORITY_RANK,
  getDomainPriorityRank,
} from '../../../src/tools/intent-resolution.js';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const KB_DIR = path.join(REPO_ROOT, 'examples/knowledgebase/im/baseline/nlp-kb');

const mockLogger = (): Logger => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
});

/**
 * Own-property membership, deliberately not `value in DOMAIN_PRIORITY_RANKS`:
 * `in` walks the prototype chain, so `constructor`/`__proto__`/`toString`
 * would read as "already ranked" and drift past this guard unnoticed (the same
 * bypass `getDomainPriorityRank` guards against with its own `Object.hasOwn`).
 */
const isRanked = (value: string): boolean => Object.hasOwn(DOMAIN_PRIORITY_RANKS, value);

/**
 * Collect every `defaults.priority` value declared across the KB.
 *
 * Deliberately mirrors `parseDefaultsFromConfig`'s own regex
 * (`/"defaults"\s*:\s*\{([^}]+)\}/`) so this test sees exactly the values
 * production would extract — a domain can declare several `defaults` blocks
 * (one per profile, e.g. mobile-connectivity's broadband + IoT), so all
 * matches are iterated, not just the first.
 */
function collectKbPriorities(): Map<string, string[]> | null {
  if (!fs.existsSync(KB_DIR)) return null; // im submodule not checked out

  const byValue = new Map<string, string[]>();
  const domains = fs
    .readdirSync(KB_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  for (const domain of domains) {
    const configPath = path.join(KB_DIR, domain, 'resolution-config.md');
    if (!fs.existsSync(configPath)) continue;
    const md = fs.readFileSync(configPath, 'utf8');
    for (const block of md.matchAll(/"defaults"\s*:\s*\{([^}]+)\}/g)) {
      const priority = block[1].match(/"priority"\s*:\s*"([^"]*)"/);
      if (!priority) continue;
      const existing = byValue.get(priority[1]) ?? [];
      existing.push(domain);
      byValue.set(priority[1], existing);
    }
  }

  return byValue;
}

describe('KB defaults.priority ↔ getDomainPriorityRank drift', () => {
  const kbPriorities = collectKbPriorities();

  test('the KB parser actually found priority declarations', () => {
    if (!kbPriorities) {
      console.warn('im submodule KB not present — skipping priority drift check.');
      return;
    }
    // Sanity: the parser is looking at real data, not silently matching nothing.
    expect(kbPriorities.size).toBeGreaterThan(0);
    expect([...kbPriorities.keys()]).toContain('critical');
  });

  test('every KB-declared priority is explicitly ranked in code', () => {
    if (!kbPriorities) return;
    const unranked = [...kbPriorities.entries()]
      .filter(([value]) => !isRanked(value))
      .map(([value, domains]) => `"${value}" (declared by: ${domains.join(', ')})`);

    expect(
      unranked,
      'KB priority values with no explicit rank in DOMAIN_PRIORITY_RANKS — they ' +
        'silently tie with "standard" during domain-ambiguity tie-breaking:\n  ' +
        unranked.join('\n  ')
    ).toEqual([]);
  });
});

describe('getDomainPriorityRank', () => {
  test('ranks the known vocabulary highest-first', () => {
    expect(getDomainPriorityRank('critical')).toBe(3);
    expect(getDomainPriorityRank('emergency')).toBe(3);
    expect(getDomainPriorityRank('high')).toBe(2);
    expect(getDomainPriorityRank('standard')).toBe(1);
  });

  test('"standard" is ranked explicitly, not by falling through', () => {
    // The whole point of the drift guard above: `standard` must be a real
    // entry, so an unrecognized value is distinguishable from a known one.
    expect(DOMAIN_PRIORITY_RANKS).toHaveProperty('standard');
  });

  test('is case- and whitespace-insensitive (KB text is hand-authored)', () => {
    expect(getDomainPriorityRank(' Critical ')).toBe(3);
    expect(getDomainPriorityRank('HIGH')).toBe(2);
  });

  test('falls back to the lowest rank on an unrecognized value', () => {
    expect(getDomainPriorityRank('urgent')).toBe(UNKNOWN_DOMAIN_PRIORITY_RANK);
    expect(getDomainPriorityRank('')).toBe(UNKNOWN_DOMAIN_PRIORITY_RANK);
    expect(UNKNOWN_DOMAIN_PRIORITY_RANK).toBe(1);
  });

  test('warns on an unrecognized value so drift is visible at runtime too', () => {
    const logger = mockLogger();
    getDomainPriorityRank('urgent', logger, 'req-1');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('priority'),
      expect.objectContaining({ priority: 'urgent', requestId: 'req-1' })
    );
  });

  test('does not warn on a known value', () => {
    const logger = mockLogger();
    getDomainPriorityRank('critical', logger, 'req-2');
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

/**
 * Regression: a KB priority word that collides with an `Object.prototype`
 * member must be treated as unrecognized, not as a hit.
 *
 * DOMAIN_PRIORITY_RANKS is a plain object, so an unguarded
 * `DOMAIN_PRIORITY_RANKS[normalized]` lookup resolves inherited members —
 * `"constructor"` yields the `Object` constructor function and `"__proto__"`
 * yields `Object.prototype`, both non-undefined, so the unknown-value branch
 * (fallback rank + drift warning) never runs. The non-numeric value then flows
 * into selectDomainContext's `priority > bestMatch.priority` comparison, where
 * it coerces to NaN and makes every comparison false — an unknown-priority
 * domain that matched first would keep winning over a later genuinely
 * `high`/`critical` domain at equal confidence.
 */
describe('getDomainPriorityRank — prototype-inherited priority words', () => {
  // Only the all-lowercase inherited members are reachable: the lookup
  // lowercases first, so `toString`/`valueOf`/`hasOwnProperty` arrive as
  // `tostring`/`valueof`/`hasownproperty` and miss the prototype anyway.
  // These two are the ones that actually collide.
  const PROTOTYPE_WORDS = ['constructor', '__proto__'];

  test.each(PROTOTYPE_WORDS)('"%s" falls back to the numeric unknown rank', (word) => {
    const rank = getDomainPriorityRank(word);

    expect(typeof rank).toBe('number');
    expect(rank).toBe(UNKNOWN_DOMAIN_PRIORITY_RANK);
    // Explicit NaN guard: the failure mode this pins is a non-numeric return
    // silently poisoning the tie-break comparison, not just a wrong number.
    expect(Number.isNaN(Number(rank))).toBe(false);
  });

  test.each(PROTOTYPE_WORDS)('"%s" warns exactly once, like any unknown word', (word) => {
    const logger = mockLogger();
    getDomainPriorityRank(word, logger, 'req-proto');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('priority'),
      expect.objectContaining({ priority: word, requestId: 'req-proto' })
    );
  });

  test.each(PROTOTYPE_WORDS)('the drift check flags "%s" as unranked', (word) => {
    // `word in DOMAIN_PRIORITY_RANKS` is true for all of these — the drift
    // guard must not be built on it, or a KB declaring one of these words
    // would pass the drift test while behaving as unranked at runtime.
    expect(isRanked(word)).toBe(false);
  });

  test('normalization does not reopen the bypass', () => {
    // Case/whitespace folding happens before the lookup, so the guard has to
    // hold for the normalized form too.
    expect(getDomainPriorityRank(' Constructor ')).toBe(UNKNOWN_DOMAIN_PRIORITY_RANK);
    expect(getDomainPriorityRank('__PROTO__')).toBe(UNKNOWN_DOMAIN_PRIORITY_RANK);
  });
});
