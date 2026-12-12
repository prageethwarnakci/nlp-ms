/**
 * Integration Test: Domain-Aware Location-Type Resolution (PRD #58)
 *
 * Live-cluster proof that bare city aliases ("melbourne", "sydney",
 * "brisbane") resolve to the location type each domain's own
 * resolution-config.md declares via defaultLocationType — region for
 * load-balancer, hospital for surgical-slice — instead of always landing
 * on whichever type happens to own the bare alias in location-registry.md.
 * Endpoint: POST /api/v1/nlp/resolutions
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import * as fs from 'fs';
import * as path from 'path';
import { expectUnverifiedLocationFlowThrough } from './helpers/intent-resolution-shared.js';

const NLP_URL = '/api/v1/nlp/resolutions';

describe.concurrent('Domain-Aware Location-Type Resolution Integration', () => {
  const integrationTest = new IntegrationTest();

  // CI's "intent-resolution" matrix job matches this file and
  // intent-resolution.test.ts by filename substring and runs them without
  // the local run-integration-tests.sh --batch forks=1 serialization (that
  // only applies to the explicit --batch flag, not CI's bare positional
  // filter). The two files' beforeAll hooks can therefore execute
  // concurrently, and both need the exact same underlying KB documents
  // (location-registry.md, load-balancer/surgical-slice configs). This
  // file must NOT do a global `DELETE /api/v1/knowledge` (it would wipe the
  // sibling file's in-flight ingestion).
  //
  // Confirmed live in CI, 2026-07-22, in this order:
  //   1. Identical literal URIs -> DUPLICATE_URI.
  //   2. A unique URI namespace avoided that, but manageKnowledge's ingest
  //      also dedupes by CONTENT SIMILARITY across URIs (not just exact-URI
  //      match) — so even under a unique URI, whichever file's POST landed
  //      second got rejected as DUPLICATE_CONTENT.
  //   3. Tolerating that error in THIS file only shifted who loses: with
  //      unique URIs, this file's ingest usually "won" the race, so the
  //      *unmodified* intent-resolution.test.ts (whose plain
  //      `expect(success).toBe(true)` has no such tolerance) started
  //      failing instead — this file's mere presence in the shared batch
  //      must never be able to break that pre-existing, previously-stable
  //      file.
  //
  // Fix: target the SAME canonical URIs intent-resolution.test.ts uses
  // (not a separate namespace), and poll for the sibling's copy to already
  // exist before ever attempting our own POST — so in the normal
  // concurrent-CI case this file never competes for the write at all. Only
  // ingest ourselves as a fallback (still tolerating a residual race) if
  // the content still isn't present after a generous wait, e.g. when this
  // file runs standalone without the sibling.
  async function ingestKbData(): Promise<void> {
    const kbBase = path.resolve(process.cwd(), 'examples/knowledgebase/im/baseline/nlp-kb');
    const TOLERATED_CODES = new Set(['DUPLICATE_URI', 'DUPLICATE_CONTENT']);

    // load-balancer covers a region-default domain; surgical-slice covers
    // the hospital-default domain — the minimum pair needed to prove
    // disambiguation picks different candidates per domain for the same
    // bare city alias. All 5 documents below are already ingested by
    // intent-resolution.test.ts under these exact URIs, which is why we
    // poll for them as a group instead of racing to write them ourselves.
    const required: Array<{ uri: string; contentPath: string[] }> = [
      { uri: 'https://x/nlp-kb/location-registry.md', contentPath: ['location-registry.md'] },
      { uri: 'https://x/load-balancer/resolution-config.md', contentPath: ['load-balancer', 'resolution-config.md'] },
      { uri: 'https://x/load-balancer/spec-identity-catalogue.md', contentPath: ['load-balancer', 'spec-identity-catalogue.md'] },
      { uri: 'https://x/surgical-slice/resolution-config.md', contentPath: ['surgical-slice', 'resolution-config.md'] },
      { uri: 'https://x/surgical-slice/spec-identity-catalogue.md', contentPath: ['surgical-slice', 'spec-identity-catalogue.md'] },
    ];

    async function existingUris(): Promise<Set<string>> {
      const response = await integrationTest.httpClient.get('/api/v1/knowledge/documents?limit=1000');
      const docs = (response as any)?.data?.documents ?? [];
      return new Set(docs.map((d: { uri?: string }) => d.uri).filter(Boolean));
    }

    // Single shared poll across ALL required docs: whichever this file
    // (or the sibling) still needs, in one pass, rather than a full
    // per-document backoff that would multiply the standalone-run wait.
    let missing = required;
    for (let attempt = 0; attempt < 24 && missing.length > 0; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
      const existing = await existingUris();
      missing = missing.filter((doc) => !existing.has(doc.uri));
    }

    for (const doc of missing) {
      const content = fs.readFileSync(path.join(kbBase, ...doc.contentPath), 'utf-8');
      const response = await integrationTest.httpClient.post('/api/v1/knowledge', { uri: doc.uri, content });
      const alreadyPresent = !response?.success && TOLERATED_CODES.has((response as any)?.error?.code);
      expect(
        response?.success || alreadyPresent,
        `Ingest ${doc.uri}: ${JSON.stringify(response)}`
      ).toBe(true);
    }
  }

  beforeAll(async () => {
    const kubeconfig = process.env.KUBECONFIG;
    expect(kubeconfig).toContain('kubeconfig-test.yaml');

    await ingestKbData();
  }, 300000);

  describe.concurrent('Positive Cases', () => {
    test('resolves ambiguous "Melbourne" to the Region location for load-balancer', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create a load balancer in Melbourne with above 99% availability',
        submit: true,
      });

      const result = (response as any)?.data?.result;
      expect(result?.resolved).toBe(true);
      expect(result?.constraints?.locationId).toBe('AU-VIC-MEL-REG-001');
      expect(
        result?.warnings?.some((w: any) => w.code === 'VALIDATION_WARNING' && w.reason === 'LOCATION_DIVERGENCE')
      ).toBeFalsy();
    });

    test('resolves ambiguous "Melbourne" to the Hospital location for surgical-slice (unchanged)', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create a surgical slice in Melbourne',
        submit: true,
      });

      const result = (response as any)?.data?.result;
      expect(result?.resolved).toBe(true);
      expect(result?.constraints?.locationId).toBe('AU-VIC-MEL-HOSP-001');
    });

    test('resolves ambiguous "Sydney" to the Region location for load-balancer', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create a load balancer in Sydney with above 99% availability',
        submit: true,
      });

      const result = (response as any)?.data?.result;
      expect(result?.resolved).toBe(true);
      expect(result?.constraints?.locationId).toBe('AU-NSW-SYD-REG-001');
    });

    test('resolves ambiguous "Brisbane" to the Region location for load-balancer', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create a load balancer in Brisbane with above 99% availability',
        submit: true,
      });

      const result = (response as any)?.data?.result;
      expect(result?.resolved).toBe(true);
      expect(result?.constraints?.locationId).toBe('AU-QLD-BNE-REG-001');
    });

    test('explicit "Sydney DC" alias is unaffected by ambiguous-alias disambiguation', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer in Sydney DC',
        submit: true,
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          result: expect.objectContaining({
            resolved: true,
            constraints: expect.objectContaining({ locationId: 'AU-NSW-SYD-DC-001' }),
          }),
        },
      });
    });

    // Edge case: an explicit, fully-qualified phrase must win over the
    // domain's defaultLocationType — disambiguation only applies to the
    // BARE alias ("melbourne"), never overriding an explicit one
    // ("melbourne hospital"), even for a region-default domain that would
    // otherwise pick the region for a bare "melbourne".
    test('explicit "Melbourne Hospital" phrase resolves to Hospital even for the region-default load-balancer domain', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer in Melbourne Hospital',
        submit: true,
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          result: expect.objectContaining({
            resolved: true,
            constraints: expect.objectContaining({ locationId: 'AU-VIC-MEL-HOSP-001' }),
          }),
        },
      });
    });
  });

  describe.concurrent('Negative Cases', () => {
    // An unrecognized location phrase must still flow through as
    // 'unverified' exactly as before this PRD — the new
    // ambiguous-alias grouping/disambiguation must never be consulted for
    // an alias that isn't in location-registry.md at all. The number is not
    // required to be exactly 0.85: the AI's own is kept when it is not lower
    // (GitHub issue #296, see expectUnverifiedLocationFlowThrough).
    test('unrecognized location phrase is unaffected by ambiguous-alias disambiguation (flows through unverified)', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer in Nowhereville',
        submit: true,
      });

      expect(response).toMatchObject({ success: true });
      expectUnverifiedLocationFlowThrough(response?.data?.result, 'Nowhereville');
    });
  });
});
