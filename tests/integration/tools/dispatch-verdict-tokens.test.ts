/**
 * Integration Test: a dispatch needs resolveIntent's signed verdict, and a confirmation token works once
 *
 * Endpoints: POST /api/v1/nlp/resolutions, POST /api/v1/nlp/dispatches
 * Spec: openspec/changes/archive/2026-12-08-sign-dispatch-verdict-and-single-use-tokens (capabilities dispatch-confirmation-gate and
 *       dispatch-override-audit), GitHub issue #237 Phase 2
 *
 * Before this change dispatchIntent read readiness from the `dispatch.ready` the caller posted back, and a confirmation
 * token was a bare HMAC of its body: a hand-built `ready: true` was dispatch-ready, and one token sent the same request as
 * often as it was posted. Now resolveIntent signs `dispatch.verdict` and dispatchIntent trusts only that; a token carries an
 * issue time and a nonce and is spent by the first real dispatch it confirms.
 *
 * The honest flow uses a real resolveIntent result (KB and AI, retried until ready like the other write tests) and one
 * created intent: a dry run with the token, the confirmed dispatch, then the same token posted twice more with other
 * session ids. Each replay is refused before anything is built or sent, so the stub IC-MS received one create. The
 * refusals of a result resolveIntent did not sign need neither KB nor AI. Every case posts its own data, so the cases run
 * concurrently.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { DISPATCH_URL, resolveUntilDispatchReady } from './helpers/intent-resolution-shared.js';
import { fixtureDocsForDomains, installKbFixtureHooks } from './helpers/kb-fixture-ensure.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';

describe.concurrent('A dispatch needs the signed verdict, and a confirmation token works once (#237 Phase 2)', () => {
  const integrationTest = new IntegrationTest();
  const runId = Date.now();

  describe('an honest write resolved by resolveIntent', () => {
    installKbFixtureHooks(integrationTest, fixtureDocsForDomains(['surgical-slice']));

    test('dry run, confirmed dispatch, then the same token refused twice with other session ids, no new token for the spent verdict, and nothing more sent', async () => {
      const resolveResult = await resolveUntilDispatchReady(integrationTest, 'create surgical slice in Sydney');
      expect(resolveResult).toMatchObject({
        resolved: true,
        operation: { operation: 'createIntent' },
        dispatch: {
          ready: true,
          verdict: expect.stringMatching(/^v\d+\.[A-Za-z0-9_-]+\.[0-9a-f]{64}$/),
          confirmationToken: expect.stringMatching(/^v\d+\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/),
        },
      });
      const confirmationToken = resolveResult.dispatch.confirmationToken;

      // A dry run sends nothing and does not spend the token.
      const preview = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult, confirmationToken, dryRun: true });
      expect(preview).toMatchObject({ success: true, data: { result: { status: 'dry_run', operation: 'createIntent' } } });

      const dispatched = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult,
        confirmationToken,
        sessionId: `verdict-tokens-A-${runId}`,
      });
      expect(dispatched).toMatchObject({
        success: true,
        data: { result: { status: 'dispatched', operation: 'createIntent', response: { status: 201 } } },
      });

      for (const session of ['B', 'C']) {
        const replay = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult,
          confirmationToken,
          sessionId: `verdict-tokens-${session}-${runId}`,
        });
        expect(replay).toMatchObject({
          success: true,
          data: {
            result: {
              status: 'rejected',
              error: { code: 'TOKEN_ALREADY_USED', message: expect.stringContaining('already been used') },
              sessionId: `verdict-tokens-${session}-${runId}`,
            },
          },
        });
        // Refused before a request was built: nothing reached IC-MS.
        expect((replay as { data: { result: object } }).data.result).not.toHaveProperty('response');
        expect((replay as { data: { result: object } }).data.result).not.toHaveProperty('request');
      }

      // Cross-agent review CR-001: the dispatch spent the verdict too. Posting the same result without its confirmation
      // body and token, which would otherwise earn a new bootstrap token, is refused, and no token is issued.
      const strippedDispatch = { ...resolveResult.dispatch };
      delete strippedDispatch.confirmationBody;
      delete strippedDispatch.confirmationToken;
      const stripped = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: { ...resolveResult, dispatch: strippedDispatch },
        sessionId: `verdict-tokens-D-${runId}`,
      });
      expect(stripped).toMatchObject({
        success: true,
        data: {
          result: {
            status: 'rejected',
            error: { code: 'VERDICT_ALREADY_USED', message: expect.stringContaining('Resolve the intent again') },
            sessionId: `verdict-tokens-D-${runId}`,
          },
        },
      });
      expect((stripped as { data: { result: object } }).data.result).not.toHaveProperty('confirmationToken');
      expect((stripped as { data: { result: object } }).data.result).not.toHaveProperty('response');
    }, 300000);
  });

  describe('a result resolveIntent did not sign', () => {
    const forgedDelete = (verdict?: string) => ({
      resolved: true,
      operation: {
        service: 'ic-ms',
        operation: 'deleteIntent',
        operationClass: 'destructive',
        inScope: true,
        confidence: 1,
        reason: 'defined',
        target: { intentId: `verdict-tokens-victim-${runId}` },
      },
      dispatch: { ready: true, ...(verdict === undefined ? {} : { verdict }) },
    });

    // The forged verdict carries the current version prefix, read from one the shared helper signs, so it is refused for its
    // MAC and not for an old version (OpenSpec change share-dispatch-spent-nonce-store, design D10, moves the version on).
    const verdictVersion = (withSignedVerdict(forgedDelete()).dispatch as { verdict: string }).verdict.split('.')[0];

    test.each([
      ['no verdict', undefined, 'VERDICT_MISSING'],
      ['a verdict the service did not sign', `${verdictVersion}.${Buffer.from('{"ready":true}').toString('base64url')}.${'0'.repeat(64)}`, 'VERDICT_INVALID'],
    ])('a hand-built ready:true delete with %s is not ready, and nothing is sent', async (_label, verdict, reason) => {
      const response = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: forgedDelete(verdict),
        confirmationToken: `v2.${Date.now()}.${'1'.repeat(32)}.${'2'.repeat(64)}`,
      });

      expect(response).toMatchObject({
        success: true,
        data: { result: { status: 'error', reason, error: { code: 'DISPATCH_NOT_READY' } } },
      });
      expect((response as { data: { result: object } }).data.result).not.toHaveProperty('request');
    });

    test('override of a hand-built held delete is refused, and no token is issued', async () => {
      const response = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: { ...forgedDelete(), dispatch: { ready: false } },
        override: true,
      });

      expect(response).toMatchObject({
        success: true,
        data: { result: { status: 'rejected', reason: 'VERDICT_MISSING', error: { code: 'OVERRIDE_NOT_ALLOWED' } } },
      });
      expect((response as { data: { result: object } }).data.result).not.toHaveProperty('confirmationToken');
    });
  });
});
