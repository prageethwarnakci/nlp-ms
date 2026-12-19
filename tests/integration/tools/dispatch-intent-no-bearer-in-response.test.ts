/**
 * Integration Test: the request dispatchIntent returns carries no service credential
 *
 * Endpoint: POST /api/v1/nlp/dispatches
 * Issue: #238
 * Spec: openspec/changes/archive/2026-12-03-dispatch-strip-bearer-from-returned-request
 *       (capability dispatch-confirmation-gate, requirement "The request returned to the
 *       caller carries no credential")
 *
 * Every response that carries a `request` used to carry
 * `request.headers.Authorization = "Bearer <IC_MS_BEARER_TOKEN>"`, so any caller of nlp-ms could
 * read the service token from a dry run of a read: no write, confirmation token or override needed.
 * The cases below pin both halves of the requirement:
 *
 *   - NEGATIVE: the returned `request` has no `Authorization` header in any letter case, still has
 *     a `headers` object with `Content-Type`, and neither the configured token nor `Bearer ` appears
 *     anywhere in the serialized `request`.
 *   - POSITIVE: the request that is SENT to IC-MS still carries `Authorization: Bearer <token>`.
 *
 * What the stub IC-MS can and cannot prove about the sent request
 * (tests/integration/infrastructure/stub-ic-ms-server.js): only POST /intent and
 * POST /intentSpecification (`handleCreate`) check `Authorization`; they answer 401 when it is
 * missing and 403 when it lacks the `Bearer ` prefix. GET, PATCH, PUT and DELETE do not check it.
 * So the proof that the wire still carries the header is a CONFIRMED CREATE answered 201; a
 * dispatched read says nothing about authentication. The ETag read and update of a conditional
 * write are not checked by the stubs either, and are pinned by the unit tests instead.
 *
 * Both service tokens of the integration cluster are the literal below
 * (run-integration-tests.sh sets ic-ms-bearer-token and id-ms-bearer-token to it).
 *
 * Read cases post an honest read result, as resolveIntent returns one (class read, dispatch.ready
 * true, no token), the same shape tests/integration/tools/dispatch-class-trust.test.ts posts. They
 * need no KB, AI or override. The write cases need a token signed by the server, so they use a real
 * resolveIntent result; their KB hooks are scoped to that block so a KB problem cannot fail the
 * read cases. No case uses override:true.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import type { RestApiResponse } from '../helpers/http-client.js';
import { DISPATCH_URL, resolveUntilDispatchReady } from './helpers/intent-resolution-shared.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';
import { fixtureDocsForDomains, installKbFixtureHooks } from './helpers/kb-fixture-ensure.js';

// run-integration-tests.sh: --from-literal=ic-ms-bearer-token / id-ms-bearer-token for the test cluster.
const SERVICE_BEARER_TOKEN = 'integration-test-bearer';

// What a returned `request` must look like: headers still an object holding Content-Type, nothing else
// that is a credential, and no trace of the token or a Bearer scheme anywhere in the serialized request.
const REQUEST_WITHOUT_CREDENTIAL = {
  headersIsObject: true,
  authorizationHeaderNames: [],
  carriesServiceToken: false,
  carriesBearerPrefix: false,
  contentType: 'application/json',
};

// The observable facts about a returned `request`, gathered so one toMatchObject reports all of them
// together. Header names are compared case-insensitively: header names are.
function describeReturnedRequest(request: unknown) {
  const headers = (request as { headers?: unknown } | undefined)?.headers;
  const headersIsObject = typeof headers === 'object' && headers !== null && !Array.isArray(headers);
  const headerRecord = headersIsObject ? (headers as Record<string, string>) : {};
  const serialized = JSON.stringify(request) ?? '';
  return {
    headersIsObject,
    authorizationHeaderNames: Object.keys(headerRecord).filter((name) => /^authorization$/i.test(name)),
    carriesServiceToken: serialized.includes(SERVICE_BEARER_TOKEN),
    carriesBearerPrefix: serialized.includes('Bearer '),
    contentType: headerRecord['Content-Type'],
  };
}

// The parts of a dispatchIntent result and of a resolveIntent result these cases read. Everything is
// optional: a missing field must surface as a failed toMatchObject, not as a TypeError.
interface DispatchOutcome {
  status?: string;
  operation?: string;
  request?: { method?: string; path?: string; headers?: unknown };
  response?: { status?: number; body?: { id?: unknown } };
}

interface ResolveOutcome {
  resolved?: boolean;
  operation?: { operation?: string };
  dispatch?: { ready?: boolean; confirmationToken?: string };
}

function resultOf(response: RestApiResponse): DispatchOutcome | undefined {
  return response.data?.result;
}

describe.concurrent('dispatchIntent returns no service credential in the request it hands back (#238)', () => {
  const integrationTest = new IntegrationTest();

  // An honest listIntents read, shaped as resolveIntent returns one: class read, a ready verdict signed for it
  // (issue #237 Phase 2, helpers/signed-dispatch-verdict.ts), no confirmation token. Reads need no token, so this needs
  // neither KB, AI nor override.
  function dispatchListIntents(extra: { dryRun?: boolean } = {}) {
    return integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: withSignedVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'listIntents',
          operationClass: 'read',
          inScope: true,
          confidence: 1,
          reason: 'defined',
        },
      }),
      ...extra,
    });
  }

  describe('a read', () => {
    test('NEGATIVE: a dry run of a read returns its request without Authorization', async () => {
      // A dry run of a catalogue read is answered `dry_run`, as every other dry run is, because nothing is sent
      // (issue #285; dispatchRead used to ignore dryRun and answer `dispatched`, which this test left unasserted).
      const outcome = resultOf(await dispatchListIntents({ dryRun: true }));

      expect({
        outcome: {
          status: outcome?.status,
          operation: outcome?.operation,
          method: outcome?.request?.method,
          path: outcome?.request?.path,
        },
        returnedRequest: describeReturnedRequest(outcome?.request),
      }).toMatchObject({
        outcome: { status: 'dry_run', operation: 'listIntents', method: 'GET', path: '/intentManagement/v5/intent' },
        returnedRequest: REQUEST_WITHOUT_CREDENTIAL,
      });
    });

    test('NEGATIVE: a real dispatch is answered and returns a request with no Authorization and no token', async () => {
      // The stub's GET /intent does not check Authorization, so `dispatched` here proves nothing about
      // the outbound header; the confirmed create below does. This case pins the returned request only.
      const outcome = resultOf(await dispatchListIntents());

      expect({
        outcome: {
          status: outcome?.status,
          operation: outcome?.operation,
          responseStatus: outcome?.response?.status,
          method: outcome?.request?.method,
        },
        returnedRequest: describeReturnedRequest(outcome?.request),
      }).toMatchObject({
        outcome: { status: 'dispatched', operation: 'listIntents', responseStatus: 200, method: 'GET' },
        returnedRequest: REQUEST_WITHOUT_CREDENTIAL,
      });
    });
  });

  describe('a write resolved by resolveIntent', () => {
    // The KB a create needs: the location registry and the surgical-slice domain. Scoped to this block.
    installKbFixtureHooks(integrationTest, fixtureDocsForDomains(['surgical-slice']));

    // One resolve and one confirmed dispatch, shared by the cases below: AI resolution is the slow and
    // variable step, and the confirmed write is sent exactly once, so these cases stay valid if a
    // confirmation token ever becomes single-use (#237).
    let readyCreate: Promise<ResolveOutcome> | undefined;
    let confirmedCreate: Promise<RestApiResponse> | undefined;

    function resolveReadyCreate(): Promise<ResolveOutcome> {
      readyCreate ??= resolveUntilDispatchReady(integrationTest, 'create surgical slice in Sydney').then((result: ResolveOutcome) => {
        // Names whether a token is present, never the token itself (it is an approval credential).
        expect(
          {
            resolved: result?.resolved,
            ready: result?.dispatch?.ready,
            operation: result?.operation?.operation,
            hasConfirmationToken: typeof result?.dispatch?.confirmationToken === 'string',
          },
          'precondition: resolveIntent must return a dispatch-ready createIntent that carries a confirmation token'
        ).toMatchObject({ resolved: true, ready: true, operation: 'createIntent', hasConfirmationToken: true });
        return result;
      });
      return readyCreate;
    }

    function dispatchConfirmedCreate(): Promise<RestApiResponse> {
      confirmedCreate ??= resolveReadyCreate().then((resolveResult) =>
        integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult,
          confirmationToken: resolveResult.dispatch?.confirmationToken,
        })
      );
      return confirmedCreate;
    }

    test('NEGATIVE: a write without a confirmation token returns a needs_confirmation request with no Authorization and no token', async () => {
      const resolveResult = await resolveReadyCreate();

      const outcome = resultOf(await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult }));

      expect({
        outcome: {
          status: outcome?.status,
          operation: outcome?.operation,
          method: outcome?.request?.method,
        },
        returnedRequest: describeReturnedRequest(outcome?.request),
      }).toMatchObject({
        outcome: { status: 'needs_confirmation', operation: 'createIntent', method: 'POST' },
        returnedRequest: REQUEST_WITHOUT_CREDENTIAL,
      });
    });

    test('POSITIVE: a confirmed create is dispatched, so the request sent to IC-MS still carried Authorization: Bearer', async () => {
      // stub-ic-ms-server.js handleCreate answers 401 without an Authorization header and 403 without the
      // `Bearer ` prefix, so 201 can only follow a request that carried `Authorization: Bearer <token>`.
      const response = await dispatchConfirmedCreate();
      const outcome = resultOf(response);

      expect({
        success: response.success,
        outcome: {
          status: outcome?.status,
          operation: outcome?.operation,
          responseStatus: outcome?.response?.status,
          createdId: typeof outcome?.response?.body?.id,
        },
      }).toMatchObject({
        success: true,
        outcome: { status: 'dispatched', operation: 'createIntent', responseStatus: 201, createdId: 'string' },
      });
    });

    test('NEGATIVE: that same confirmed create returns a request with no Authorization and no token', async () => {
      const outcome = resultOf(await dispatchConfirmedCreate());

      expect({
        outcome: {
          status: outcome?.status,
          operation: outcome?.operation,
          method: outcome?.request?.method,
        },
        returnedRequest: describeReturnedRequest(outcome?.request),
      }).toMatchObject({
        outcome: { status: 'dispatched', operation: 'createIntent', method: 'POST' },
        returnedRequest: REQUEST_WITHOUT_CREDENTIAL,
      });
    });
  });
});
