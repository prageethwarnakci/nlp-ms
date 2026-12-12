/**
 * DISPATCH VERDICT: signing and reading (OpenSpec change sign-dispatch-verdict-and-single-use-tokens, design D1 and
 * D2; spec `dispatch-confirmation-gate`, requirements "resolveIntent signs a dispatch verdict" and "dispatchIntent takes
 * readiness and holds only from a valid verdict").
 *
 * The verdict is the only source of `ready` and the holds for dispatchIntent. This file pins the module on its own:
 * a verdict reads back exactly what was signed, any edit of it reads as invalid, it expires with the token lifetime,
 * and it is bound to the posted operation, target ids and request body (by digest), ignoring what JSON and MCP may
 * change without changing the request (key order, null members, labels the signature does not cover).
 */
import { describe, test, expect, afterEach } from 'vitest';
import { createHmac } from 'crypto';
import { signDispatchVerdict, readDispatchVerdict, type VerdictHolds } from '../../../src/tools/dispatch-verdict';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';

const SECRET = 'verdict-test-secret';
const ISSUED = 1_700_000_000_000;
const LIFETIME = 15 * 60 * 1000;
const BODY_CANARY = 'BODY-CANARY-237';
/** The text the verdict MAC starts with (design D10 of share-dispatch-spent-nonce-store moved it from v1 to v2). */
const VERDICT_MAC_DOMAIN = 'nlp-ms.dispatch-verdict.v2';

function deleteResult(overrides: Record<string, unknown> = {}): IntentResolutionResult {
  return {
    resolved: true,
    operation: {
      service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined',
      target: { intentId: 'int-1' },
    },
    requestBody: { name: BODY_CANARY, nested: { a: 1, b: [1, 2] } },
    ...overrides,
  } as unknown as IntentResolutionResult;
}

const READY: VerdictHolds = { ready: true, withheld: [], noOverride: [] };
const HELD: VerdictHolds = { ready: false, withheld: ['AI_ONLY_UNCORROBORATED', 'LOCATION_NOT_GROUNDED'], noOverride: ['AI_ONLY_UNCORROBORATED'] };

/** The result as dispatchIntent receives it: carrying the verdict signed for `signedFor`. */
function posted(signedFor: IntentResolutionResult, holds: VerdictHolds, postedAs: IntentResolutionResult = signedFor, now = ISSUED) {
  const verdict = signDispatchVerdict(signedFor, holds, SECRET, now);
  return { ...postedAs, dispatch: { ready: holds.ready, ...(postedAs.dispatch ?? {}), verdict } } as IntentResolutionResult;
}

afterEach(() => {
  delete process.env.DISPATCH_TOKEN_TTL_SECONDS;
});

describe('a verdict reads back what was signed', () => {
  test.each([
    ['ready', READY],
    ['held, with the holds that refuse an override', HELD],
  ])('%s', (_label, holds) => {
    expect(readDispatchVerdict(posted(deleteResult(), holds), SECRET, ISSUED)).toEqual({ status: 'valid', ...holds, nonce: expect.stringMatching(/^[0-9a-f]{32}$/), expiresAt: ISSUED + LIFETIME });
  });

  // OpenSpec change share-dispatch-spent-nonce-store (design D10): the verdict moved from v1 to v2 with its MAC domain, so a
  // verdict a version with a per-process spent-nonce store issued never verifies here.
  test('the verdict is a v2 string and carries the body only as a digest', () => {
    const verdict = signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED);
    expect(verdict).toMatch(/^v2\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    const payload = JSON.parse(Buffer.from(verdict.split('.')[1], 'base64url').toString('utf8'));
    expect(payload).toMatchObject({
      ready: true, withheld: [], noOverride: [], operation: 'deleteIntent', service: 'ic-ms', operationClass: 'destructive',
      target: { intentId: 'int-1' }, body: expect.stringMatching(/^[0-9a-f]{64}$/), iat: ISSUED,
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(verdict).not.toContain(BODY_CANARY);
    expect(Buffer.from(verdict.split('.')[1], 'base64url').toString('utf8')).not.toContain(BODY_CANARY);
  });

  // Cross-agent review CR-001: the nonce identifies one verdict, which a real write spends.
  test('two verdicts signed for the same result at the same time differ by their nonce, which the reading returns', () => {
    const first = posted(deleteResult(), READY);
    const second = posted(deleteResult(), READY);
    expect(first.dispatch!.verdict).not.toBe(second.dispatch!.verdict);
    const reading = readDispatchVerdict(first, SECRET, ISSUED);
    const payload = JSON.parse(Buffer.from(first.dispatch!.verdict!.split('.')[1], 'base64url').toString('utf8'));
    expect(reading).toMatchObject({ status: 'valid', nonce: payload.nonce });
  });

  test('a result with no operation and no body signs nulls, and reads back', () => {
    const result = { resolved: false } as IntentResolutionResult;
    const holds = { ready: false, withheld: ['OPERATION_MISSING'], noOverride: ['OPERATION_MISSING'] };
    expect(readDispatchVerdict(posted(result, holds), SECRET, ISSUED)).toEqual({ status: 'valid', ...holds, nonce: expect.stringMatching(/^[0-9a-f]{32}$/), expiresAt: ISSUED + LIFETIME });
  });
});

describe('a missing or edited verdict is not trusted', () => {
  test.each([
    ['no dispatch object', {}],
    ['a dispatch object with no verdict', { dispatch: { ready: true } }],
    ['a verdict that is not a string', { dispatch: { ready: true, verdict: { ready: true } } }],
    ['an empty verdict', { dispatch: { ready: true, verdict: '' } }],
  ])('%s reads as missing', (_label, extra) => {
    expect(readDispatchVerdict({ ...deleteResult(), ...extra } as IntentResolutionResult, SECRET, ISSUED)).toEqual({ status: 'missing' });
  });

  test('a posted result that is not an object reads as missing', () => {
    expect(readDispatchVerdict(undefined, SECRET, ISSUED)).toEqual({ status: 'missing' });
    expect(readDispatchVerdict('a string' as unknown as IntentResolutionResult, SECRET, ISSUED)).toEqual({ status: 'missing' });
  });

  function withVerdict(verdict: string) {
    return { ...deleteResult(), dispatch: { ready: true, verdict } } as IntentResolutionResult;
  }
  const flip = (text: string, index: number) => text.slice(0, index) + (text[index] === 'A' ? 'B' : 'A') + text.slice(index + 1);

  test('changing any one character of the payload or the signature makes it invalid', () => {
    const verdict = signDispatchVerdict(deleteResult(), HELD, SECRET, ISSUED);
    const [, payload] = verdict.split('.');
    const macStart = verdict.lastIndexOf('.') + 1;
    for (const index of [3, 3 + Math.floor(payload.length / 2), 2 + payload.length, macStart, verdict.length - 1]) {
      const edited = index >= macStart
        ? verdict.slice(0, index) + (verdict[index] === '0' ? '1' : '0') + verdict.slice(index + 1)
        : flip(verdict, index);
      expect(readDispatchVerdict(withVerdict(edited), SECRET, ISSUED).status).toBe('invalid');
    }
  });

  test('a payload rewritten to say ready, with the original signature, is invalid', () => {
    const verdict = signDispatchVerdict(deleteResult(), HELD, SECRET, ISSUED);
    const [version, payload, mac] = verdict.split('.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const forged = Buffer.from(JSON.stringify({ ...decoded, ready: true, withheld: [], noOverride: [] })).toString('base64url');
    expect(readDispatchVerdict(withVerdict(`${version}.${forged}.${mac}`), SECRET, ISSUED)).toEqual({ status: 'invalid' });
  });

  // Cross-agent review CR-001: a real write spends the verdict's nonce, so a payload without a well-formed one, even signed
  // with the right secret, is not trusted (every verdict without a nonce would otherwise share one spend).
  test.each([
    ['no nonce', (p: Record<string, unknown>) => { delete p.nonce; return p; }],
    ['an empty nonce', (p: Record<string, unknown>) => ({ ...p, nonce: '' })],
    ['a nonce that is not 32 hex characters', (p: Record<string, unknown>) => ({ ...p, nonce: 'Z'.repeat(32) })],
    ['a nonce that is a number', (p: Record<string, unknown>) => ({ ...p, nonce: 12 })],
  ])('a payload with %s, signed with the right secret, is invalid', (_label, edit) => {
    const [version, payload] = signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED).split('.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const resigned = Buffer.from(JSON.stringify(edit(decoded))).toString('base64url');
    const mac = createHmac('sha256', SECRET).update(`${VERDICT_MAC_DOMAIN}\n${resigned}`).digest('hex');
    expect(readDispatchVerdict(withVerdict(`${version}.${resigned}.${mac}`), SECRET, ISSUED)).toEqual({ status: 'invalid' });
  });

  test('the same payload re-signed with its nonce is valid: the test above signs the way the code does', () => {
    const [version, payload] = signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED).split('.');
    const mac = createHmac('sha256', SECRET).update(`${VERDICT_MAC_DOMAIN}\n${payload}`).digest('hex');
    expect(readDispatchVerdict(withVerdict(`${version}.${payload}.${mac}`), SECRET, ISSUED).status).toBe('valid');
  });

  test('with no secret to verify it with, a verdict reads as invalid, and no verdict as missing', () => {
    const result = posted(deleteResult(), READY);
    expect(readDispatchVerdict(result, undefined, ISSUED)).toEqual({ status: 'invalid' });
    expect(readDispatchVerdict(result, '', ISSUED)).toEqual({ status: 'invalid' });
    expect(readDispatchVerdict(deleteResult(), undefined, ISSUED)).toEqual({ status: 'missing' });
  });

  test.each([
    ['another secret', () => signDispatchVerdict(deleteResult(), READY, 'another-secret', ISSUED)],
    ['another version', () => signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED).replace(/^v2\./, 'v3.')],
    // Design D10: a current verdict whose version is changed back to the previous one.
    ['the previous version', () => signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED).replace(/^v2\./, 'v1.')],
    ['an extra part', () => `${signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED)}.extra`],
    ['a confirmation-token-shaped string', () => 'v3.1700000000000.00112233445566778899aabbccddeeff.' + 'a'.repeat(64)],
    ['a previous-format confirmation-token-shaped string', () => 'v2.1700000000000.00112233445566778899aabbccddeeff.' + 'a'.repeat(64)],
    ['plain text', () => 'ready'],
  ])('%s is invalid', (_label, make) => {
    expect(readDispatchVerdict(withVerdict(make()), SECRET, ISSUED)).toEqual({ status: 'invalid' });
  });
});

describe('a verdict expires with the token lifetime', () => {
  test('valid one millisecond before 15 minutes, expired at 15 minutes', () => {
    const result = posted(deleteResult(), READY);
    expect(readDispatchVerdict(result, SECRET, ISSUED + LIFETIME - 1).status).toBe('valid');
    expect(readDispatchVerdict(result, SECRET, ISSUED + LIFETIME)).toEqual({ status: 'expired' });
  });

  test('DISPATCH_TOKEN_TTL_SECONDS sets its lifetime too', () => {
    process.env.DISPATCH_TOKEN_TTL_SECONDS = '60';
    const result = posted(deleteResult(), READY);
    expect(readDispatchVerdict(result, SECRET, ISSUED + 59_999).status).toBe('valid');
    expect(readDispatchVerdict(result, SECRET, ISSUED + 60_000)).toEqual({ status: 'expired' });
  });

  // Cross-agent review CR-002: only another replica's small clock skew is allowed, so a clock step back lengthens a verdict's
  // lifetime by one minute at most.
  test('a verdict issued more than one minute in the future is expired; one issued a minute ahead is valid', () => {
    expect(readDispatchVerdict(posted(deleteResult(), READY, deleteResult(), ISSUED + 60_001), SECRET, ISSUED)).toEqual({ status: 'expired' });
    expect(readDispatchVerdict(posted(deleteResult(), READY, deleteResult(), ISSUED + 5 * 60_000), SECRET, ISSUED)).toEqual({ status: 'expired' });
    expect(readDispatchVerdict(posted(deleteResult(), READY, deleteResult(), ISSUED + 60_000), SECRET, ISSUED).status).toBe('valid');
  });
});

describe('a verdict is bound to the posted operation, target ids and request body', () => {
  const signed = deleteResult();
  const withOperation = (operation: Record<string, unknown>) =>
    deleteResult({ operation: { ...signed.operation, ...operation } });

  test.each([
    ['another operation name', withOperation({ operation: 'getIntent' }), ['operation']],
    ['another target id', withOperation({ target: { intentId: 'int-2' } }), ['target']],
    ['the same id under another key', withOperation({ target: { draftId: 'int-1' } }), ['target']],
    ['an id added under a second key', withOperation({ target: { intentId: 'int-1', id: 'int-9' } }), ['target']],
    ['no target', withOperation({ target: undefined }), ['target']],
    ['another request body', deleteResult({ requestBody: { name: 'other' } }), ['requestBody']],
    ['no request body', deleteResult({ requestBody: undefined }), ['requestBody']],
    ['a reordered array in the body', deleteResult({ requestBody: { name: BODY_CANARY, nested: { a: 1, b: [2, 1] } } }), ['requestBody']],
    ['the operation, the body and the target', deleteResult({
      operation: { ...signed.operation, operation: 'getIntent', target: { intentId: 'int-2' } }, requestBody: {},
    }), ['operation', 'requestBody', 'target']],
    ['no operation at all', deleteResult({ operation: undefined }), ['operation', 'target']],
  ])('%s is a mismatch naming the differing parts', (_label, postedAs, differing) => {
    expect(readDispatchVerdict(posted(signed, READY, postedAs), SECRET, ISSUED)).toEqual({ status: 'mismatch', differing });
  });

  test.each([
    ['the body with its keys in another order', deleteResult({ requestBody: { nested: { b: [1, 2], a: 1 }, name: BODY_CANARY } })],
    ['a null member added to the body', deleteResult({ requestBody: { name: BODY_CANARY, nested: { a: 1, b: [1, 2] }, extra: null } })],
    ['the target with a null id under another key', withOperation({ target: { intentId: 'int-1', draftId: null } })],
    ['the target with a non-id member', withOperation({ target: { intentId: 'int-1', note: 'x' } })],
    ['another operationClass label (the catalogue class is what is signed)', withOperation({ operationClass: 'read' })],
    ['another confidence, reason or service label', withOperation({ confidence: 0.1, reason: 'inferred', service: 'id-ms' })],
    ['another dispatch.ready', deleteResult({ dispatch: { ready: false } })],
    ['edited warnings', deleteResult({ warnings: [] })],
  ])('%s still matches', (_label, postedAs) => {
    expect(readDispatchVerdict(posted(signed, HELD, postedAs), SECRET, ISSUED)).toEqual({ status: 'valid', ...HELD, nonce: expect.stringMatching(/^[0-9a-f]{32}$/), expiresAt: ISSUED + LIFETIME });
  });

  test('a result that went through a JSON round trip still matches', () => {
    const roundTripped = JSON.parse(JSON.stringify(posted(signed, READY)));
    expect(readDispatchVerdict(roundTripped, SECRET, ISSUED)).toEqual({ status: 'valid', ...READY, nonce: expect.stringMatching(/^[0-9a-f]{32}$/), expiresAt: ISSUED + LIFETIME });
  });
});

// OpenSpec change share-dispatch-spent-nonce-store (GitHub issue #350, design D10): the verdict a version with a per-process
// spent-nonce store issued is `v1.` with MAC domain nlp-ms.dispatch-verdict.v1. Its spend may be recorded only in that
// version's memory, so this version must not trust it: it reads as invalid, and its result is not ready.
describe('a verdict in the previous format (v1) reads as invalid (design D10)', () => {
  function withVerdict(verdict: string) {
    return { ...deleteResult(), dispatch: { ready: true, verdict } } as IntentResolutionResult;
  }

  function previousFormatVerdict(result: IntentResolutionResult, holds: VerdictHolds): string {
    const current = signDispatchVerdict(result, holds, SECRET, ISSUED);
    const payload = current.split('.')[1];
    const mac = createHmac('sha256', SECRET).update(`nlp-ms.dispatch-verdict.v1\n${payload}`).digest('hex');
    return `v1.${payload}.${mac}`;
  }

  test('a v1 verdict with a valid MAC under the previous domain is invalid', () => {
    const verdict = previousFormatVerdict(deleteResult(), READY);
    expect(verdict).toMatch(/^v1\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(readDispatchVerdict(withVerdict(verdict), SECRET, ISSUED)).toEqual({ status: 'invalid' });
  });

  test('the previous domain under the current version is invalid too: the version and the MAC domain both moved', () => {
    const payload = signDispatchVerdict(deleteResult(), READY, SECRET, ISSUED).split('.')[1];
    const mac = createHmac('sha256', SECRET).update(`nlp-ms.dispatch-verdict.v1\n${payload}`).digest('hex');
    expect(readDispatchVerdict(withVerdict(`v2.${payload}.${mac}`), SECRET, ISSUED)).toEqual({ status: 'invalid' });
  });
});
