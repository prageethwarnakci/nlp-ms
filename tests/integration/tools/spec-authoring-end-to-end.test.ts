/**
 * Integration Test: NLP-Driven IntentSpecification Creation (spec-creation-nlp PRD)
 *
 * Exercises the full path: natural language -> POST /api/v1/nlp/resolutions
 * -> dispatch gate + confirmation token -> POST /api/v1/nlp/dispatches
 * (dry-run, then real) -> stub ID-MS POST /intentSpecification.
 *
 * KB fixtures: examples/knowledgebase/im/baseline/nlp-kb/{surgical-slice,load-balancer}.
 * surgical-slice's spec-identity-catalogue.md carries a "Spec Authoring
 * Template" block (added for this PRD); load-balancer's deliberately does
 * not, to exercise SPEC_TEMPLATE_NOT_FOUND.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { deleteAllKnowledge } from '../helpers/kb-delete-all.js';
import * as fs from 'fs';
import * as path from 'path';

const NLP_URL = '/api/v1/nlp/resolutions';
const DISPATCH_URL = '/api/v1/nlp/dispatches';

describe('Spec Authoring End-to-End Integration', () => {
  const integrationTest = new IntegrationTest();

  async function ingestKbData(): Promise<void> {
    const kbBase = path.resolve(process.cwd(), 'examples/knowledgebase/im/baseline/nlp-kb');

    for (const domain of ['surgical-slice', 'load-balancer']) {
      for (const doc of ['resolution-config.md', 'spec-identity-catalogue.md']) {
        const content = fs.readFileSync(path.join(kbBase, domain, doc), 'utf-8');
        const response = await integrationTest.httpClient.post('/api/v1/knowledge', {
          uri: `https://x/${domain}/${doc}`,
          content,
        });
        expect(response?.success, `Ingest ${domain}/${doc}: ${JSON.stringify(response)}`).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  beforeAll(async () => {
    const kubeconfig = process.env.KUBECONFIG;
    expect(kubeconfig).toContain('kubeconfig-test.yaml');

    // Self-contained: wipe any KB state left by a prior batch on a reused
    // cluster before ingesting this file's own fixtures (see
    // intent-resolution.test.ts for the same pattern/rationale). A failed
    // delete-all stops here with its own response (#371).
    await deleteAllKnowledge(integrationTest.httpClient);
    await ingestKbData();
  }, 300000);

  const SURGICAL_SLICE_SPEC_INTENT =
    'create an intent specification for surgical slice with spec key hospital-surgical-slice-spec';

  // manageKnowledge's ingest submits an async Kubernetes Job and returns
  // success once SUBMITTED, not once indexed (see beforeAll's flat 2s sleeps,
  // the same completion proxy used in intent-resolution.test.ts). Under the
  // extra load of running after other files in the same batch, that proxy can
  // occasionally undershoot before the KB is queryable. Retry the resolve call
  // a few times rather than lengthen the shared ingestKbData pattern — a
  // genuine regression still fails identically on every attempt.
  async function resolveSurgicalSliceSpecCreation(
    attempts = 3,
    delayMs = 2000
  ): Promise<any> {
    let result: any;
    for (let i = 0; i < attempts; i++) {
      const resolveRes = await integrationTest.httpClient.post(NLP_URL, {
        intent: SURGICAL_SLICE_SPEC_INTENT,
      });
      result = (resolveRes as any)?.data?.result;
      if (result?.resolved && result?.dispatch?.ready) return result;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return result;
  }

  describe('Positive workflow', () => {
    test('resolves, gates, and dispatches a createSpecification intent to stub ID-MS', async () => {
      // Step 1: Resolve
      const resolveResult = await resolveSurgicalSliceSpecCreation();

      expect(resolveResult).toMatchObject({
        resolved: true,
        operation: {
          service: 'id-ms',
          operation: 'createSpecification',
          operationClass: 'create',
          inScope: true,
          reason: 'defined',
        },
        dispatch: {
          ready: true,
        },
        requestBody: {
          specKey: 'hospital-surgical-slice-spec',
          '@type': 'IntentSpecification',
          '@baseType': 'EntitySpecification',
          expressionSpecification: { expressionLanguage: 'JSON-LD' },
        },
      });
      expect(typeof resolveResult.dispatch.confirmationToken).toBe('string');
      expect(resolveResult.dispatch.confirmationToken.length).toBeGreaterThan(0);
      // Never Intent-shaped fields (proves the correct stripper ran).
      expect(resolveResult.requestBody).not.toHaveProperty('humanExpression');
      expect(resolveResult.requestBody).not.toHaveProperty('intentSpecification');
      // Never server-managed fields.
      for (const forbidden of ['id', 'draftId', 'version', 'href', 'lifecycleStatus']) {
        expect(resolveResult.requestBody).not.toHaveProperty(forbidden);
      }

      // Step 2: Dry-run dispatch — preview only, no side effects
      const dryRunRes = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult,
        confirmationToken: resolveResult.dispatch.confirmationToken,
        dryRun: true,
      });
      const dryRunOutcome = (dryRunRes as any)?.data?.result;
      expect(dryRunOutcome).toMatchObject({
        status: 'dry_run',
        request: {
          method: 'POST',
          path: '/intentManagement/v5/intentSpecification',
        },
      });

      // Step 3: Real dispatch — executes against stub ID-MS
      const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult,
        confirmationToken: resolveResult.dispatch.confirmationToken,
      });
      const dispatchOutcome = (dispatchRes as any)?.data?.result;

      expect(dispatchOutcome).toMatchObject({
        status: 'dispatched',
        operation: 'createSpecification',
        operationClass: 'create',
      });
      expect(dispatchOutcome.response?.status).toBe(201);
      expect(typeof dispatchOutcome.response?.body?.id).toBe('string');
      expect(dispatchOutcome.response?.body?.state).toBe('draft');
    }, 300000);
  });

  describe('Negative cases', () => {
    test('domain has spec identity but no authoring template -> resolution fails with SPEC_TEMPLATE_NOT_FOUND, never reaches dispatch', async () => {
      const resolveRes = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create an intent specification for load balancer',
      });
      const result = (resolveRes as any)?.data?.result;

      expect(result.resolved).toBe(false);
      expect(result.errors).toContainEqual(
        expect.objectContaining({ code: 'SPEC_NOT_FOUND', reason: 'SPEC_TEMPLATE_NOT_FOUND' })
      );
      expect(result.dispatch?.ready).toBeFalsy();
      expect(result.requestBody).toBeUndefined();
    }, 300000);

    test('dispatch without a confirmation token is rejected, not silently executed', async () => {
      const resolveResult = await resolveSurgicalSliceSpecCreation();
      expect(resolveResult.dispatch.ready).toBe(true);

      const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult,
        // confirmationToken deliberately omitted
      });
      const outcome = (dispatchRes as any)?.data?.result;
      expect(outcome.status).toBe('needs_confirmation');
    }, 300000);

    test('dispatch with a tampered confirmation token is rejected', async () => {
      const resolveResult = await resolveSurgicalSliceSpecCreation();
      expect(resolveResult.dispatch.ready).toBe(true);

      const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult,
        confirmationToken: `${resolveResult.dispatch.confirmationToken}tampered`,
      });
      const outcome = (dispatchRes as any)?.data?.result;
      expect(outcome.status).toBe('rejected');
      expect(outcome.error?.code).toBe('INVALID_TOKEN');
    }, 300000);
  });
});
