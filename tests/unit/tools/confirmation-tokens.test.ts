/**
 * Confirmation Token Tests — HMAC signing and verification, lifetime and single use.
 *
 * Since OpenSpec change sign-dispatch-verdict-and-single-use-tokens (issue #237 Phase 2) a token expires after
 * DISPATCH_TOKEN_TTL_SECONDS (default 900) and a nonce can be spent once. A token in the old bare-HMAC format no longer
 * verifies.
 *
 * Since OpenSpec change share-dispatch-spent-nonce-store (GitHub issue #350):
 *   - a token is `v3.<issued-at ms>.<nonce>.<mac>` with MAC domain nlp-ms.confirmation-token.v3 (design D10), so a token a
 *     version with a per-process store issued (`v2.`) never verifies;
 *   - spends go through a SpentNonceStore (design D3), chosen once on first use: by SPENT_NONCE_STORE (`postgres` or
 *     `memory`) when set, otherwise Postgres when ANY POSTGRES_* variable is set and memory when none is (OpenSpec change
 *     make-spent-nonce-store-mode-explicit, GitHub issue #421: a partial configuration fails closed). The in-memory store keeps a spent nonce until its expiry plus the longest lifetime plus the
 *     clock skew allowance (design D4);
 *   - every test that reaches the store installs a fresh in-memory store, so none reaches a database because the shell has
 *     POSTGRES_HOST set (cross-agent review CR-003). The selection tests clear the installed store, and put the environment
 *     and the cached selection back after each case.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import { Pool } from 'pg';
import {
  signConfirmation,
  verifyConfirmation,
  checkConfirmation,
  confirmationLifetimeMs,
  spendConfirmation,
  spendConfirmationAndVerdict,
  isVerdictSpent,
  setSpentNonceStoreForTests,
  createInMemorySpentNonceStore,
  activeSpentNonceStoreForTests,
  SPENT_NONCE_RETENTION_MS,
  MAX_CLOCK_SKEW_MS,
  getConfirmationSecret,
} from '../../../src/tools/confirmation-tokens';
import { dbErrorFields } from '../../../src/db/db-error-fields';

/** The v3 token shape: version, issue time in ms, a 32-hex nonce, a 64-hex MAC. */
const V3_TOKEN = /^v3\.\d+\.[a-f0-9]{32}\.[a-f0-9]{64}$/;

describe('Confirmation Tokens', () => {
  const secret = 'test-secret-key-12345';
  const body = { operation: 'submitExistingDraft', target: { draftId: 'int-001' }, submit: true };

  describe('Signing', () => {
    test('sign produces a v3 token carrying its issue time', () => {
      const token = signConfirmation(body, secret, 1_700_000_000_000);
      expect(token).toMatch(V3_TOKEN);
      expect(token.split('.')[1]).toBe('1700000000000');
    });

    test('the same body and secret produce a different token each time (a fresh nonce)', () => {
      const token1 = signConfirmation(body, secret, 1_700_000_000_000);
      const token2 = signConfirmation(body, secret, 1_700_000_000_000);
      expect(token1).not.toBe(token2);
      expect(token1.split('.')[2]).not.toBe(token2.split('.')[2]);
      expect(verifyConfirmation(token1, body, secret, 1_700_000_000_000)).toBe(true);
      expect(verifyConfirmation(token2, body, secret, 1_700_000_000_000)).toBe(true);
    });

    test('a token signed for one body does not verify for another', () => {
      const token = signConfirmation(body, secret);
      expect(verifyConfirmation(token, { ...body, submit: false }, secret)).toBe(false);
    });

    test('a token signed with one secret does not verify with another', () => {
      const token = signConfirmation(body, secret);
      expect(verifyConfirmation(token, body, 'different-secret')).toBe(false);
    });
  });

  describe('Verification', () => {
    test('verify returns true for matching token', () => {
      const token = signConfirmation(body, secret);
      const verified = verifyConfirmation(token, body, secret);
      expect(verified).toBe(true);
    });

    test('verify returns false for tampered body', () => {
      const token = signConfirmation(body, secret);
      const tamperedBody = { ...body, submit: false };
      const verified = verifyConfirmation(token, tamperedBody, secret);
      expect(verified).toBe(false);
    });

    test('verify returns false for wrong secret', () => {
      const token = signConfirmation(body, secret);
      const verified = verifyConfirmation(token, body, 'wrong-secret');
      expect(verified).toBe(false);
    });

    test('verify returns false for tampered token', () => {
      const token = signConfirmation(body, secret);
      const last = token.length - 1;
      const tamperedToken = token.substring(0, last) + (token[last] === 'a' ? 'b' : 'a'); // flip a bit
      const verified = verifyConfirmation(tamperedToken, body, secret);
      expect(verified).toBe(false);
    });

    test.each([
      ['the issue time', 1],
      ['the nonce', 2],
    ])('verify returns false when %s is changed', (_label, index) => {
      const token = signConfirmation(body, secret, 1_700_000_000_000);
      const parts = token.split('.');
      parts[index] = index === 1 ? String(Number(parts[1]) + 1) : `${parts[2].slice(0, -1)}${parts[2].endsWith('0') ? '1' : '0'}`;
      expect(verifyConfirmation(parts.join('.'), body, secret, 1_700_000_000_000)).toBe(false);
    });
  });

  describe('Edge Cases', () => {
    test('empty body can be signed', () => {
      const token = signConfirmation({}, secret);
      expect(token).toMatch(V3_TOKEN);
      expect(verifyConfirmation(token, {}, secret)).toBe(true);
    });

    test('nested objects are handled correctly', () => {
      const complex = {
        operation: 'createIntent',
        params: { target: { id: 'int-1', nested: { deep: 'value' } }, other: [1, 2, 3] },
      };
      const token = signConfirmation(complex, secret);
      expect(verifyConfirmation(token, complex, secret)).toBe(true);
    });

    test('array order matters', () => {
      const token = signConfirmation({ items: [1, 2, 3] }, secret);
      expect(verifyConfirmation(token, { items: [3, 2, 1] }, secret)).toBe(false);
    });

    test('whitespace in the JSON a body was parsed from does not matter', () => {
      const compact = JSON.stringify({ a: 1, b: 2 });
      const spaced = JSON.stringify({ a: 1, b: 2 }, null, 2);
      const token = signConfirmation(JSON.parse(compact), secret);
      expect(verifyConfirmation(token, JSON.parse(spaced), secret)).toBe(true);
    });
  });

  describe('Timing-Safe Comparison', () => {
    test('token verification is resistant to timing attacks (constant-time)', () => {
      // This is a basic test; real timing-attack resistance requires benchmarking.
      // Here we just verify that wrong tokens take roughly the same time to reject.
      const token = signConfirmation(body, secret);
      const wrongToken1 = 'a'.repeat(64); // completely different
      const wrongToken2 = token.substring(0, token.length - 1) + (token.endsWith('f') ? 'e' : 'f'); // 1 character difference

      // Both should be rejected (not testing actual timing, just behavior)
      expect(verifyConfirmation(wrongToken1, body, secret)).toBe(false);
      expect(verifyConfirmation(wrongToken2, body, secret)).toBe(false);
    });
  });

  describe('Empty Token', () => {
    test('empty string token is rejected, not short-circuited to valid', () => {
      const token = signConfirmation(body, secret);
      // Sanity: a real token is never the empty string.
      expect(token).not.toBe('');
      expect(verifyConfirmation('', body, secret)).toBe(false);
    });

    test('empty string token against an empty-body signature is still rejected', () => {
      // Guards against a length-based short-circuit that could let '' verify
      // against a degenerate signed body.
      const emptyBodyToken = signConfirmation({}, secret);
      expect(verifyConfirmation('', {}, secret)).toBe(false);
      expect(emptyBodyToken).not.toBe('');
    });
  });

  describe('Format change (issue #237 Phase 2)', () => {
    test('a token in the format issued before this change does not verify, and reads as invalid', () => {
      // The old token: a bare HMAC-SHA256 of the null-dropped JSON of the body, 64 hex characters.
      const oldToken = createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');
      expect(oldToken).toMatch(/^[a-f0-9]{64}$/);
      expect(verifyConfirmation(oldToken, body, secret)).toBe(false);
      expect(checkConfirmation(oldToken, body, secret)).toEqual({ status: 'invalid' });
    });

    test.each([
      ['a non-string', 42],
      ['undefined', undefined],
      ['a wrong version', 'v4.1700000000000.00112233445566778899aabbccddeeff.' + 'a'.repeat(64)],
      ['a non-numeric issue time', 'v3.soon.00112233445566778899aabbccddeeff.' + 'a'.repeat(64)],
      ['a short nonce', 'v3.1700000000000.0011.' + 'a'.repeat(64)],
      ['an extra part', 'v3.1700000000000.00112233445566778899aabbccddeeff.' + 'a'.repeat(64) + '.x'],
    ])('%s reads as invalid', (_label, token) => {
      expect(checkConfirmation(token, body, secret, 1_700_000_000_000)).toEqual({ status: 'invalid' });
    });
  });

  // OpenSpec change share-dispatch-spent-nonce-store (GitHub issue #350, design D10). A version with a per-process store
  // issued `v2.` tokens under MAC domain nlp-ms.confirmation-token.v2, and their spends were only in that version's memory.
  // So this version refuses them, whatever their MAC: a spend lost with that memory can never send a second write here.
  describe('Cutover from the per-process store (design D10)', () => {
    const ISSUED = 1_700_000_000_000;
    const NONCE = '00112233445566778899aabbccddeeff';
    const bodyText = (value: unknown) => String(JSON.stringify(value, (_key, v: unknown) => (v === null ? undefined : v)));
    const macOver = (domain: string, issuedAt: number, nonce: string) =>
      createHmac('sha256', secret).update(`${domain}\n${issuedAt}\n${nonce}\n${bodyText(body)}`).digest('hex');

    test('a token in the previous format (v2., a valid MAC under the previous domain) is invalid', () => {
      const previous = `v2.${ISSUED}.${NONCE}.${macOver('nlp-ms.confirmation-token.v2', ISSUED, NONCE)}`;
      expect(checkConfirmation(previous, body, secret, ISSUED)).toEqual({ status: 'invalid' });
      expect(verifyConfirmation(previous, body, secret, ISSUED)).toBe(false);
    });

    test('a current token whose version is changed back to v2 is invalid', () => {
      const current = signConfirmation(body, secret, ISSUED);
      expect(checkConfirmation(current, body, secret, ISSUED).status).toBe('valid');
      expect(checkConfirmation(current.replace(/^v3\./, 'v2.'), body, secret, ISSUED)).toEqual({ status: 'invalid' });
    });

    test('a v3 token whose MAC covers the previous domain is invalid: the version and the MAC domain both moved', () => {
      const mixed = `v3.${ISSUED}.${NONCE}.${macOver('nlp-ms.confirmation-token.v2', ISSUED, NONCE)}`;
      expect(checkConfirmation(mixed, body, secret, ISSUED)).toEqual({ status: 'invalid' });
    });

    test('a current token is v3 and its MAC covers the v3 domain', () => {
      const token = signConfirmation(body, secret, ISSUED);
      const [, issuedAt, nonce, mac] = token.split('.');
      expect(mac).toBe(macOver('nlp-ms.confirmation-token.v3', Number(issuedAt), nonce));
    });
  });

  describe('Lifetime', () => {
    const ISSUED = 1_700_000_000_000;
    const original = process.env.DISPATCH_TOKEN_TTL_SECONDS;

    afterEach(() => {
      if (original === undefined) delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
      else process.env.DISPATCH_TOKEN_TTL_SECONDS = original;
    });

    test.each([
      [undefined, 900],
      ['', 900],
      ['60', 60],
      ['1', 1],
      ['86400', 86400],
      ['0', 900],
      ['-5', 900],
      ['86401', 900],
      ['1.5', 900],
      ['15m', 900],
      [' 60 ', 900],
    ])('DISPATCH_TOKEN_TTL_SECONDS=%j gives a lifetime of %i seconds', (value, seconds) => {
      if (value === undefined) delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
      else process.env.DISPATCH_TOKEN_TTL_SECONDS = value;
      expect(confirmationLifetimeMs()).toBe(seconds * 1000);
    });

    test('a token is valid until one millisecond before its lifetime ends, and expired from then on (default 15 minutes)', () => {
      delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
      const token = signConfirmation(body, secret, ISSUED);
      const lifetime = 15 * 60 * 1000;
      expect(checkConfirmation(token, body, secret, ISSUED + lifetime - 1)).toMatchObject({ status: 'valid', expiresAt: ISSUED + lifetime });
      expect(checkConfirmation(token, body, secret, ISSUED + lifetime)).toEqual({ status: 'expired' });
      expect(verifyConfirmation(token, body, secret, ISSUED + lifetime)).toBe(false);
    });

    test('a configured lifetime of 60 seconds: valid at 59 seconds, expired at 60', () => {
      process.env.DISPATCH_TOKEN_TTL_SECONDS = '60';
      const token = signConfirmation(body, secret, ISSUED);
      expect(checkConfirmation(token, body, secret, ISSUED + 59_000).status).toBe('valid');
      expect(checkConfirmation(token, body, secret, ISSUED + 60_000)).toEqual({ status: 'expired' });
    });

    // Cross-agent review CR-002: a token issued up to one lifetime ahead used to be accepted, so a clock stepped back by
    // that much doubled its lifetime. Only another replica's small clock skew is allowed now.
    test('a token issued more than one minute ahead of now reads as expired: a clock step lengthens a lifetime by a minute at most', () => {
      delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
      expect(checkConfirmation(signConfirmation(body, secret, ISSUED + 60_001), body, secret, ISSUED)).toEqual({ status: 'expired' });
      expect(checkConfirmation(signConfirmation(body, secret, ISSUED + 5 * 60_000), body, secret, ISSUED)).toEqual({ status: 'expired' });
      expect(checkConfirmation(signConfirmation(body, secret, ISSUED + 60_000), body, secret, ISSUED).status).toBe('valid');
    });

    test('a tampered token reads as invalid, not expired, whatever its age', () => {
      const token = signConfirmation(body, secret, ISSUED);
      expect(checkConfirmation(token, { other: true }, secret, ISSUED + 10 * 24 * 3600 * 1000)).toEqual({ status: 'invalid' });
    });

    test('a valid check carries the nonce of the token', () => {
      const token = signConfirmation(body, secret, ISSUED);
      expect(checkConfirmation(token, body, secret, ISSUED)).toEqual({ status: 'valid', nonce: token.split('.')[2], expiresAt: ISSUED + 900_000 });
    });
  });

  describe('Single use', () => {
    const ISSUED = 1_700_000_000_000;
    let clock = ISSUED;
    let store: ReturnType<typeof createInMemorySpentNonceStore>;

    // A fresh in-memory store with a clock the test moves, installed through the seam (design D3, cross-agent review
    // CR-003), and cleared after each test.
    beforeEach(() => {
      clock = ISSUED;
      store = createInMemorySpentNonceStore(() => clock);
      setSpentNonceStoreForTests(store);
      delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
    });

    afterEach(() => {
      setSpentNonceStoreForTests(undefined);
      delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
    });

    function validCheck(now = ISSUED) {
      const check = checkConfirmation(signConfirmation(body, secret, now), body, secret, now);
      if (check.status !== 'valid') throw new Error('expected a valid token');
      return check;
    }

    test('a token can be spent once; the second spend is refused', async () => {
      const check = validCheck();
      expect(await spendConfirmation(check)).toBe(true);
      clock = ISSUED + 1;
      expect(await spendConfirmation(check)).toBe(false);
      clock = ISSUED + 899_999;
      expect(await spendConfirmation(check)).toBe(false);
    });

    test('two tokens for the same body are spent independently', async () => {
      const first = validCheck();
      const second = validCheck();
      expect(await spendConfirmation(first)).toBe(true);
      expect(await spendConfirmation(second)).toBe(true);
    });

    // Cross-agent review CR-001: a real write spends the dispatch verdict it was confirmed under together with its token.
    const verdict = (nonce: string) => ({ nonce, expiresAt: ISSUED + 900_000 });

    test('a token and its verdict are spent together; another token for the same verdict is refused', async () => {
      const v = verdict('a'.repeat(32));
      expect(await isVerdictSpent(v)).toBe(false);
      expect(await spendConfirmationAndVerdict(validCheck(), v)).toBe('spent');
      clock = ISSUED + 1;
      expect(await isVerdictSpent(v)).toBe(true);
      expect(await spendConfirmationAndVerdict(validCheck(), v)).toBe('verdict-used');
    });

    test('a spent token is named first, before its spent verdict, and a refused spend marks nothing new', async () => {
      const v = verdict('b'.repeat(32));
      const token = validCheck();
      expect(await spendConfirmationAndVerdict(token, v)).toBe('spent');
      expect(await spendConfirmationAndVerdict(token, v)).toBe('token-used');

      const unspent = validCheck();
      expect(await spendConfirmationAndVerdict(unspent, v)).toBe('verdict-used');
      expect(store.size()).toBe(2);
      expect(await spendConfirmationAndVerdict(unspent, verdict('c'.repeat(32)))).toBe('spent');
      expect(store.size()).toBe(4);
    });

    test('a token nonce and a verdict nonce with the same text do not collide', async () => {
      const token = validCheck();
      expect(await spendConfirmationAndVerdict(token, verdict(token.nonce))).toBe('spent');
    });

    // Design D4: pruning at expiry would let a nonce spent under a 900 s lifetime be spent again once the lifetime is raised,
    // and a replica whose clock runs ahead could prune what another still needs. So a spent nonce is kept until its expiry
    // plus the longest configurable lifetime (86400 s) plus the clock skew allowance.
    test('the retention bound is the longest lifetime plus the clock skew allowance', () => {
      expect(SPENT_NONCE_RETENTION_MS).toBe(86_400_000 + MAX_CLOCK_SKEW_MS);
    });

    test('a spent nonce is kept past its expiry until the retention bound, and pruned after it', async () => {
      const token = validCheck(ISSUED);
      const v = verdict('d'.repeat(32));
      expect(await spendConfirmationAndVerdict(token, v)).toBe('spent');
      expect(store.size()).toBe(2);

      // At its expiry, and up to the retention bound after it, the spend is still recorded.
      clock = token.expiresAt;
      expect(await isVerdictSpent(v)).toBe(true);
      clock = token.expiresAt + SPENT_NONCE_RETENTION_MS;
      expect(await isVerdictSpent(v)).toBe(true);
      expect(await spendConfirmationAndVerdict(token, undefined)).toBe('token-used');
      expect(store.size()).toBe(2);

      // One millisecond past the bound both are pruned.
      clock = token.expiresAt + SPENT_NONCE_RETENTION_MS + 1;
      expect(await isVerdictSpent(v)).toBe(false);
      expect(store.size()).toBe(0);
    });

    test('a nonce spent under a 900 s lifetime stays spent when the lifetime is raised to 86400 s', async () => {
      const token = signConfirmation(body, secret, ISSUED);
      const atSpend = checkConfirmation(token, body, secret, ISSUED);
      if (atSpend.status !== 'valid') throw new Error('expected a valid token');
      expect(await spendConfirmationAndVerdict(atSpend, undefined)).toBe('spent');

      // Long after the 900 s expiry, the operator raises the lifetime: the same token verifies again.
      process.env.DISPATCH_TOKEN_TTL_SECONDS = '86400';
      clock = ISSUED + 80_000_000;
      const later = checkConfirmation(token, body, secret, clock);
      expect(later.status).toBe('valid');
      if (later.status !== 'valid') return;
      expect(await spendConfirmationAndVerdict(later, undefined)).toBe('token-used');
    });
  });

  // Design D3: the store is chosen lazily, on first use, and cached for the life of the process. POSTGRES_HOST set and not
  // empty selects Postgres (a partial configuration too, which then fails closed); unset or empty selects memory, with one
  // warning. These cases clear the installed store and the cached selection, and put the environment back after each case.
  describe('Store selection (design D3)', () => {
    const PG_KEYS = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;
    const ENV_KEYS = [...PG_KEYS, 'SPENT_NONCE_STORE'] as const;
    const ISSUED = Date.now();
    let savedEnv: Record<string, string | undefined> = {};
    let warnings: string[] = [];
    let errors: string[] = [];

    /** Set SPENT_NONCE_STORE (undefined deletes it). */
    function setMode(value: string | undefined): void {
      if (value === undefined) delete process.env.SPENT_NONCE_STORE;
      else process.env.SPENT_NONCE_STORE = value;
    }

    /** What a spend or a check rejects with, or undefined when it did not reject. */
    async function refusalOf(attempt: () => Promise<unknown>): Promise<unknown> {
      return attempt().then(
        () => undefined,
        (error: unknown) => error
      );
    }

    function setPostgresEnv(values: Partial<Record<(typeof PG_KEYS)[number], string | undefined>>): void {
      for (const key of PG_KEYS) {
        const value = values[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const UNREACHABLE = { POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '1', POSTGRES_DB: 'nope', POSTGRES_USER: 'nope', POSTGRES_PASSWORD: 'nope' };

    function validCheck() {
      const check = checkConfirmation(signConfirmation(body, secret, ISSUED), body, secret, ISSUED);
      if (check.status !== 'valid') throw new Error('expected a valid token');
      return check;
    }

    beforeEach(() => {
      savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
      setSpentNonceStoreForTests(undefined);
      warnings = [];
      errors = [];
      setMode(undefined);
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      });
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(' '));
      });
    });

    afterEach(() => {
      setSpentNonceStoreForTests(undefined);
      for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      vi.restoreAllMocks();
    });

    test.each([
      ['unset', undefined],
      ['empty', ''],
      ['whitespace-only', '  '],
    ])('with every POSTGRES_* variable %s the in-memory store is selected, with one warning that single use holds per process only', async (_label, value) => {
      setPostgresEnv(Object.fromEntries(PG_KEYS.map((key) => [key, value])));
      const check = validCheck();
      const v = { nonce: 'e'.repeat(32), expiresAt: ISSUED + 900_000 };

      expect(await isVerdictSpent(v)).toBe(false);
      expect(await spendConfirmationAndVerdict(check, v)).toBe('spent');
      expect(await spendConfirmationAndVerdict(check, v)).toBe('token-used');
      expect(activeSpentNonceStoreForTests().kind).toBe('memory');

      const perProcess = warnings.filter((line) => line.includes('per process'));
      expect(perProcess).toHaveLength(1);
      expect(perProcess[0]).toContain('WARN');
      expect(perProcess[0]).toContain('POSTGRES_');
      expect(errors).toEqual([]);
    });

    test('a complete Postgres configuration selects the Postgres store, connects only when used, and an unreachable one fails closed', async () => {
      setPostgresEnv(UNREACHABLE);
      const connect = vi.spyOn(Pool.prototype, 'connect');

      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
      expect(connect).not.toHaveBeenCalled();
      expect(warnings.filter((line) => line.includes('per process'))).toEqual([]);

      const started = Date.now();
      const refusal = await spendConfirmationAndVerdict(validCheck(), undefined).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(refusal).toBeDefined();
      expect(dbErrorFields(refusal, 'spend')).toMatchObject({ operation: 'spend', reason: 'connect' });
      expect(Date.now() - started).toBeLessThan(3_500);
      await expect(isVerdictSpent({ nonce: 'f'.repeat(32) })).rejects.toBeDefined();
    });

    // Issue #421: any POSTGRES_* variable means Postgres is meant. A partial configuration selects the Postgres store, whose
    // every spend and check then rejects with a config error: it never falls back to memory, so nothing is spent there.
    const PARTIAL: Array<[string, Partial<typeof UNREACHABLE>, string[]]> = [
      ['only POSTGRES_PASSWORD', { POSTGRES_PASSWORD: 'secretvalue' }, ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER']],
      ['only POSTGRES_DB', { POSTGRES_DB: 'secretvalue' }, ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_USER', 'POSTGRES_PASSWORD']],
      ['only POSTGRES_USER', { POSTGRES_USER: 'secretvalue' }, ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_PASSWORD']],
      ['only POSTGRES_PORT', { POSTGRES_PORT: '5432' }, ['POSTGRES_HOST', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']],
      ['an empty POSTGRES_HOST with the rest set', { ...UNREACHABLE, POSTGRES_HOST: '', POSTGRES_PASSWORD: 'secretvalue' }, ['POSTGRES_HOST']],
      ['no POSTGRES_HOST with the rest set', { ...UNREACHABLE, POSTGRES_HOST: undefined, POSTGRES_PASSWORD: 'secretvalue' }, ['POSTGRES_HOST']],
      ['only POSTGRES_HOST', { POSTGRES_HOST: 'db.example.internal' }, ['POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD']],
      ['an empty POSTGRES_PASSWORD with the rest set', { ...UNREACHABLE, POSTGRES_PASSWORD: '' }, ['POSTGRES_PASSWORD']],
      // CR-001: a whitespace-only value is missing, like an empty one: named in the error line and a config error, not a connect error.
      ['a whitespace-only POSTGRES_HOST with the rest set', { ...UNREACHABLE, POSTGRES_HOST: '   ', POSTGRES_PASSWORD: 'secretvalue' }, ['POSTGRES_HOST']],
      ['a whitespace-only POSTGRES_PASSWORD with the rest set', { ...UNREACHABLE, POSTGRES_PASSWORD: ' \t ' }, ['POSTGRES_PASSWORD']],
    ];

    test.each(PARTIAL)('%s, without SPENT_NONCE_STORE, selects Postgres and fails closed with a config error, never memory', async (_label, env, missing) => {
      setPostgresEnv(env);

      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
      const refusal = await refusalOf(() => spendConfirmationAndVerdict(validCheck(), undefined));
      expect(dbErrorFields(refusal, 'spend')).toEqual({ operation: 'spend', reason: 'config' });
      expect(await refusalOf(() => isVerdictSpent({ nonce: 'f'.repeat(32) }))).toBeDefined();
      expect(warnings.filter((line) => line.includes('per process'))).toEqual([]);

      // One error line names the missing variables, and no value.
      const incomplete = errors.filter((line) => line.includes('incomplete'));
      expect(incomplete).toHaveLength(1);
      for (const name of missing) expect(incomplete[0]).toContain(name);
      expect(incomplete[0]).not.toContain('secretvalue');
      expect(incomplete[0]).not.toContain('db.example.internal');
    });

    test.each(PARTIAL)('%s, with SPENT_NONCE_STORE=postgres, fails closed the same way', async (_label, env) => {
      setPostgresEnv(env);
      setMode('postgres');

      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
      const refusal = await refusalOf(() => spendConfirmationAndVerdict(validCheck(), undefined));
      expect(dbErrorFields(refusal, 'spend')).toEqual({ operation: 'spend', reason: 'config' });
      expect(warnings.filter((line) => line.includes('per process'))).toEqual([]);
    });

    test('SPENT_NONCE_STORE=postgres with no POSTGRES_* variable fails closed: it never falls back to memory', async () => {
      setPostgresEnv({});
      setMode('postgres');

      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
      const refusal = await refusalOf(() => spendConfirmationAndVerdict(validCheck(), undefined));
      expect(dbErrorFields(refusal, 'spend')).toEqual({ operation: 'spend', reason: 'config' });
      expect(warnings.filter((line) => line.includes('per process'))).toEqual([]);
    });

    test('SPENT_NONCE_STORE=postgres with every POSTGRES_* variable whitespace-only names all five as missing and fails closed', async () => {
      setPostgresEnv(Object.fromEntries(PG_KEYS.map((key) => [key, '  '])));
      setMode('postgres');

      const refusal = await refusalOf(() => spendConfirmationAndVerdict(validCheck(), undefined));
      expect(dbErrorFields(refusal, 'spend')).toEqual({ operation: 'spend', reason: 'config' });
      const incomplete = errors.filter((line) => line.includes('incomplete'));
      expect(incomplete).toHaveLength(1);
      for (const name of PG_KEYS) expect(incomplete[0]).toContain(name);
    });

    test('SPENT_NONCE_STORE=postgres with a complete configuration selects Postgres and connects only when used', () => {
      setPostgresEnv(UNREACHABLE);
      setMode('postgres');
      const connect = vi.spyOn(Pool.prototype, 'connect');

      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
      expect(connect).not.toHaveBeenCalled();
      expect(errors).toEqual([]);
    });

    // An explicit memory is the operator's choice, even beside a Postgres configuration (the audit trail can use Postgres
    // while the spent nonces stay per process). It still says that single use then holds per process only.
    test.each([
      ['no POSTGRES_* variable', {}],
      ['a complete Postgres configuration', UNREACHABLE],
      ['a partial Postgres configuration', { POSTGRES_PASSWORD: 'nope' }],
    ])('SPENT_NONCE_STORE=memory with %s selects the in-memory store and warns once, naming the variable', async (_label, env) => {
      setPostgresEnv(env);
      setMode('memory');
      const connect = vi.spyOn(Pool.prototype, 'connect');
      const check = validCheck();

      expect(await spendConfirmationAndVerdict(check, undefined)).toBe('spent');
      expect(await spendConfirmationAndVerdict(check, undefined)).toBe('token-used');
      expect(activeSpentNonceStoreForTests().kind).toBe('memory');
      expect(connect).not.toHaveBeenCalled();

      const perProcess = warnings.filter((line) => line.includes('per process'));
      expect(perProcess).toHaveLength(1);
      expect(perProcess[0]).toContain('SPENT_NONCE_STORE');
      expect(errors).toEqual([]);
    });

    test.each([
      ['empty', ''],
      ['blank', '   '],
    ])('an %s SPENT_NONCE_STORE counts as unset: the mode is derived from the POSTGRES_* variables', (_label, value) => {
      setPostgresEnv({ POSTGRES_PASSWORD: 'nope' });
      setMode(value);
      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');

      setSpentNonceStoreForTests(undefined);
      setPostgresEnv({});
      expect(activeSpentNonceStoreForTests().kind).toBe('memory');
    });

    test('SPENT_NONCE_STORE is read with its surrounding whitespace ignored', () => {
      setPostgresEnv(UNREACHABLE);
      setMode(' memory ');
      expect(activeSpentNonceStoreForTests().kind).toBe('memory');
    });

    // A mode the server does not know is a configuration error, not a reason to guess: every spend and check is refused.
    test.each(['redis-SECRETVAL', 'Postgres', 'MEMORY', 'true', 'nonexistent-store'])('SPENT_NONCE_STORE=%s is invalid: it fails closed, never memory, and logs the allowed values once', async (value) => {
      setPostgresEnv(UNREACHABLE);
      setMode(value);

      const refusal = await refusalOf(() => spendConfirmationAndVerdict(validCheck(), undefined));
      expect(dbErrorFields(refusal, 'spend')).toEqual({ operation: 'spend', reason: 'config' });
      expect(await refusalOf(() => isVerdictSpent({ nonce: 'f'.repeat(32) }))).toBeDefined();
      expect(activeSpentNonceStoreForTests().kind).not.toBe('memory');
      expect(warnings.filter((line) => line.includes('per process'))).toEqual([]);

      const invalid = errors.filter((line) => line.includes('SPENT_NONCE_STORE'));
      expect(invalid).toHaveLength(1);
      expect(invalid[0]).toContain('postgres');
      expect(invalid[0]).toContain('memory');
      // The value given is never logged: it could be a secret pasted into the wrong variable.
      expect(invalid[0]).not.toContain(value);
      expect(errors.join('\n')).not.toContain(value);
    });

    test('the selection is cached: setting POSTGRES_HOST after the first use keeps the in-memory store', async () => {
      setPostgresEnv({});
      const first = activeSpentNonceStoreForTests();
      expect(first.kind).toBe('memory');

      setPostgresEnv(UNREACHABLE);
      expect(activeSpentNonceStoreForTests()).toBe(first);
      expect(await spendConfirmationAndVerdict(validCheck(), undefined)).toBe('spent');
      expect(warnings.filter((line) => line.includes('per process'))).toHaveLength(1);
    });

    test('clearing the seam drops the cached selection, so the next use selects again', () => {
      setPostgresEnv({});
      expect(activeSpentNonceStoreForTests().kind).toBe('memory');

      setSpentNonceStoreForTests(undefined);
      setPostgresEnv(UNREACHABLE);
      expect(activeSpentNonceStoreForTests().kind).toBe('postgres');
    });

    // Cross-agent review CR-003: with POSTGRES_HOST pointing at an unreachable database, a test that installed an in-memory
    // store spends in it and never opens a connection.
    test('an installed in-memory store is used even with POSTGRES_HOST set: no connection is attempted', async () => {
      setPostgresEnv(UNREACHABLE);
      const connect = vi.spyOn(Pool.prototype, 'connect');
      const installed = createInMemorySpentNonceStore();
      setSpentNonceStoreForTests(installed);

      const v = { nonce: '9'.repeat(32), expiresAt: ISSUED + 900_000 };
      expect(await spendConfirmationAndVerdict(validCheck(), v)).toBe('spent');
      expect(await isVerdictSpent(v)).toBe(true);
      expect(installed.size()).toBe(2);
      expect(activeSpentNonceStoreForTests()).toBe(installed);
      expect(connect).not.toHaveBeenCalled();
      expect(warnings.filter((line) => line.includes('per process'))).toEqual([]);
    });
  });

  describe('getConfirmationSecret', () => {
    const originalSecret = process.env.DISPATCH_TOKEN_SECRET;

    afterEach(() => {
      if (originalSecret === undefined) {
        delete process.env.DISPATCH_TOKEN_SECRET;
      } else {
        process.env.DISPATCH_TOKEN_SECRET = originalSecret;
      }
    });

    test('returns the secret when DISPATCH_TOKEN_SECRET is set', () => {
      process.env.DISPATCH_TOKEN_SECRET = 'my-secret';
      expect(getConfirmationSecret()).toBe('my-secret');
    });

    test('throws a clear error when DISPATCH_TOKEN_SECRET is unset', () => {
      delete process.env.DISPATCH_TOKEN_SECRET;
      expect(() => getConfirmationSecret()).toThrow(
        /DISPATCH_TOKEN_SECRET environment variable not set/
      );
    });

    test('throws when DISPATCH_TOKEN_SECRET is set to an empty string', () => {
      // Empty string is falsy in JS, so the `if (!secret)` guard in
      // getConfirmationSecret treats it the same as unset — documenting this
      // so an operator setting DISPATCH_TOKEN_SECRET="" isn't surprised by a
      // generic-looking "not set" error.
      process.env.DISPATCH_TOKEN_SECRET = '';
      expect(() => getConfirmationSecret()).toThrow(
        /DISPATCH_TOKEN_SECRET environment variable not set/
      );
    });
  });
});
