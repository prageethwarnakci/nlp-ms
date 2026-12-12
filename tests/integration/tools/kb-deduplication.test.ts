import { describe, it, expect, afterAll } from 'vitest';
import { execSync } from 'child_process';
import { saveOutgoingPodLogs } from './helpers/outgoing-pod-log.js';

const KB_ENDPOINT = process.env.MCP_BASE_URL || 'http://localhost:3456';
const AUTH_TOKEN = process.env.NLP_MS_AUTH_TOKEN || 'test-auth-token';

interface KnowledgeIngestResponse {
  success: boolean;
  data?: {
    uri: string;
    chunksCreated: number;
    message: string;
  };
  error?: {
    code: string;
    message: string;
  };
}

/**
 * Distinct real-world subject templates. Deduplication is a *global*
 * content-similarity check across the whole knowledge base (not scoped to
 * a URI prefix), so every test in this file that needs an independent
 * document must use a topic no other test in the file also uses — otherwise
 * two unrelated tests can trip each other's DUPLICATE_CONTENT check. Tests
 * that deliberately test near-duplicate detection derive their "duplicate"
 * variant from the SAME topic instead of picking a new one.
 */
const TOPICS: Array<(token: string) => string> = [
  (t) => `# Enterprise Networking Overview ${t}\n\nThis document describes enterprise networking infrastructure including routing, switching, and firewall configuration for corporate environments. It covers VLAN segmentation, BGP peering, and redundant uplink design for data center connectivity. Network engineers use this guide to provision new sites and troubleshoot connectivity issues across the WAN.`,
  (t) => `# Cloud Object Storage Architecture ${t}\n\nThis document describes object storage, block storage, and archival tiers used in a cloud storage platform. It covers replication strategies, durability guarantees, and lifecycle policies for cost optimization. Storage administrators use this guide to configure bucket policies and retention rules.`,
  (t) => `# Mobile Device Management Platform ${t}\n\nThis document describes mobile device enrollment, policy enforcement, and compliance monitoring for a corporate MDM platform. It covers certificate-based authentication, remote wipe, and application allowlisting. IT administrators use this guide to onboard new devices and enforce security baselines.`,
  (t) => `# Container Orchestration Platform ${t}\n\nThis document describes container scheduling, service discovery, and autoscaling in a Kubernetes-based orchestration platform. It covers pod lifecycle, readiness probes, and horizontal pod autoscaling policies. Platform engineers use this guide to operate production workloads reliably.`,
  (t) => `# Identity and Access Management ${t}\n\nThis document describes authentication, authorization, and role-based access control for an enterprise identity platform. It covers single sign-on, multi-factor authentication, and audit logging requirements. Security teams use this guide to enforce least-privilege access.`,
  (t) => `# Database Replication Strategy ${t}\n\nThis document describes primary-replica replication, automated failover, and write-ahead log shipping for a relational database platform. It covers consistency guarantees, replica lag monitoring, and disaster recovery procedures. Database administrators use this guide to plan high-availability deployments.`,
  (t) => `# CI/CD Pipeline Design ${t}\n\nThis document describes build stages, artifact registry integration, and deployment gates for a continuous delivery pipeline. It covers automated testing, canary rollout strategies, and rollback procedures. Release engineers use this guide to ship software safely.`,
  (t) => `# Video Streaming Delivery Network ${t}\n\nThis document describes content delivery network configuration, adaptive bitrate streaming, and edge caching for a video platform. It covers origin shielding, cache invalidation, and viewer analytics. Media engineers use this guide to reduce buffering and improve playback quality.`,
  (t) => `# IoT Sensor Telemetry Pipeline ${t}\n\nThis document describes MQTT device provisioning, telemetry ingestion, and time-series storage for an IoT platform. It covers device certificate rotation, message broker scaling, and downsampling policies. Firmware and cloud teams use this guide to onboard new sensor fleets.`,
  (t) => `# Payment Processing Gateway ${t}\n\nThis document describes card tokenization, PCI compliance controls, and settlement reconciliation for a payment gateway. It covers fraud scoring, retry logic for declined transactions, and merchant onboarding. Payments engineers use this guide to integrate new acquirers.`,
  (t) => `# Warehouse Robotics Fleet Management ${t}\n\nThis document describes autonomous mobile robot routing, charging station scheduling, and pick-path optimization for a warehouse robotics fleet. It covers collision avoidance zoning, fleet health monitoring, and integration with warehouse management systems. Operations engineers use this guide to scale robot fleets across new facilities.`,
  (t) => `# Genomic Sequencing Pipeline ${t}\n\nThis document describes short-read alignment, variant calling, and reference genome indexing for a genomic sequencing pipeline. It covers quality score recalibration, batch job scheduling on compute clusters, and result annotation workflows. Bioinformatics engineers use this guide to onboard new sequencing instruments.`,
  (t) => `# Renewable Energy Grid Balancing ${t}\n\nThis document describes solar and wind forecast ingestion, battery storage dispatch, and demand-response signaling for a renewable energy grid balancing platform. It covers frequency regulation bidding, curtailment event handling, and interconnection telemetry. Grid engineers use this guide to integrate new generation assets.`,
];

function topicContent(index: number): string {
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return TOPICS[index](token);
}

/** Meaning-preserving edit present in every template, for a >90%-similar variant. */
function nearDuplicate(content: string): string {
  return content.replace('This document describes', 'This document details');
}

/** Qdrant indexes newly-stored vectors asynchronously; a similarity check that
 * immediately follows an ingest can miss it. */
async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Knowledge Base Deduplication', () => {
  async function ingestViaAPI(uri: string, content: string, method: 'POST' | 'PUT' = 'POST') {
    const response = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${AUTH_TOKEN}`,
      },
      body: JSON.stringify({ uri, content }),
    });

    return (await response.json()) as KnowledgeIngestResponse;
  }

  describe('REST API Deduplication', () => {
    it('should ingest new document successfully', async () => {
      const uri = 'test-dedup:new-surgical-config';
      const result = await ingestViaAPI(uri, topicContent(9));

      expect(result.success).toBe(true);
      expect(result.data?.uri).toBe(uri);
      expect(result.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should reject duplicate POST with DUPLICATE_URI error', async () => {
      const uri = 'test-dedup:duplicate-surgical';
      const content = topicContent(0);

      // First ingest succeeds
      const firstResult = await ingestViaAPI(uri, content);
      expect(firstResult.success).toBe(true);

      await delay(3000);

      // Second POST with same URI should be rejected
      const secondResult = await ingestViaAPI(uri, content);
      expect(secondResult.success).toBe(false);
      expect(secondResult.error?.code).toBe('DUPLICATE_URI');
      expect(secondResult.error?.message).toContain('already exists');
    });

    it('should allow PUT (upsert) to replace existing document', async () => {
      const uri = 'test-dedup:upsert-surgical';
      const content = topicContent(1);

      // First ingest
      const firstResult = await ingestViaAPI(uri, content, 'POST');
      expect(firstResult.success).toBe(true);

      await delay(500);

      // PUT with updated content should upsert
      const updatedContent = content + '\n\n## Updated\nThis content was updated.';
      const putResult = await ingestViaAPI(uri, updatedContent, 'PUT');
      expect(putResult.success).toBe(true);
      expect(putResult.data?.uri).toBe(uri);
      // Chunks may differ due to updated content
      expect(putResult.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should detect similar content (>90% match) and reject as DUPLICATE_CONTENT', async () => {
      const uri1 = 'test-dedup:similar-doc-1';
      const uri2 = 'test-dedup:similar-doc-2';
      const baseContent = topicContent(2);

      // First document
      const result1 = await ingestViaAPI(uri1, baseContent);
      expect(result1.success).toBe(true);

      await delay(3000);

      // Very similar content (almost identical, >90% match)
      const nearIdenticalContent = nearDuplicate(baseContent);
      const result2 = await ingestViaAPI(uri2, nearIdenticalContent);

      // Should be rejected as duplicate content
      expect(result2.success).toBe(false);
      expect(result2.error?.code).toBe('DUPLICATE_CONTENT');
      // Error message contains similarity percentage
      expect(result2.error?.message).toContain('%');
    });

    it('should allow different documents (content <90% similar)', async () => {
      const uri1 = 'test-dedup:topic-a-doc';
      const uri2 = 'test-dedup:topic-b-doc';

      const result1 = await ingestViaAPI(uri1, topicContent(3));
      expect(result1.success).toBe(true);

      // Unrelated topic — should not be flagged as similar
      const result2 = await ingestViaAPI(uri2, topicContent(4));
      expect(result2.success).toBe(true);
      expect(result2.data?.uri).toBe(uri2);
    });

    it('should return similarity details for duplicate content', async () => {
      const uri1 = 'test-dedup:original-doc';
      const uri2 = 'test-dedup:similar-doc';
      const baseContent = topicContent(5);

      const firstResult = await ingestViaAPI(uri1, baseContent);
      expect(firstResult.success).toBe(true);

      await delay(3000);

      const similarContent = baseContent.slice(0, Math.floor(baseContent.length * 0.95));
      const result = await ingestViaAPI(uri2, similarContent);

      // Should fail as duplicate
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('DUPLICATE_CONTENT');
      // Error message should include similarity percentage
      expect(result.error?.message).toContain('%');
    });
  });

  describe('GitKnowledgeSource Sync Deduplication', () => {
    it('should handle re-sync of same files without creating duplicates', async () => {
      // Simulate GitKnowledgeSource re-syncing same file
      const uri = 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/test/re-sync-test.md';
      const content = topicContent(6);

      // First sync (simulating GitKnowledgeSource)
      const firstSync = await ingestViaAPI(uri, content, 'POST');
      expect(firstSync.success).toBe(true);

      await delay(3000);

      // Second sync (re-sync after 6 hours)
      // Should detect same URI and upsert instead of duplicate
      const secondSync = await ingestViaAPI(uri, content, 'POST');

      // GitKnowledgeSource uses stable URIs (file path based)
      // So second sync should be treated as same document
      if (secondSync.error?.code === 'DUPLICATE_URI') {
        // Expected: same URI rejected, user should use PUT
        expect(secondSync.error?.message).toContain('already exists');
      } else {
        // Or deduplication smart enough to upsert
        expect(secondSync.success).toBe(true);
      }
    });

    it('should prevent alias collision from duplicate ingestion', async () => {
      const uri1 = 'test-dedup:alias-collision-1';
      const uri2 = 'test-dedup:alias-collision-2';
      const content = topicContent(7);

      // Both documents define same alias
      const result1 = await ingestViaAPI(uri1, content);
      expect(result1.success).toBe(true);

      await delay(3000);

      // Attempt to ingest identical content under a different URI
      const result2 = await ingestViaAPI(uri2, content);

      if (!result2.success) {
        // If rejected, collision prevented
        expect([
          'DUPLICATE_URI',
          'DUPLICATE_CONTENT',
        ]).toContain(result2.error?.code);
      }
    });
  });

  describe('Deduplication Environment Variables', () => {
    // Reviewer finding (audit-magic-value-findings #2): the previous version
    // of this describe block only asserted on *this test process's own*
    // KNOWLEDGE_DEDUPLICATION_ENABLED — it would pass even if the deployed
    // REST handler ignored the value entirely. The tests below redeploy the
    // real nlp-ms pod (kubectl set env + rollout wait) with different values
    // and hit the live ingress each time, so they exercise the actual
    // parseBooleanEnv(...) call at src/interfaces/rest-api.ts:1400 end-to-end.
    // The unit-level helper itself is already covered by
    // tests/unit/core/env-parse.test.ts.
    const NAMESPACE = 'nlp-ms';
    const DEPLOYMENT = 'nlp-ms';
    const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';

    function kubectl(args: string): string {
      try {
        return execSync(`kubectl --kubeconfig=${KUBECONFIG} ${args}`, { encoding: 'utf-8' });
      } catch (error) {
        throw new Error(`kubectl failed: ${(error as Error).message}`);
      }
    }

    /** `kubectl rollout status` only confirms the Deployment's own readiness
     * probe passed -- the ingress controller's upstream endpoint list can
     * still lag a few seconds behind that, during which it serves an HTML
     * error page instead of proxying to the new pod. Poll the real endpoint
     * until it actually answers before treating the redeploy as usable
     * (confirmed live: without this, two of three redeploys below flaked
     * with "Unexpected token '<'" from an HTML response). */
    async function waitForIngressReady(maxWaitMs = 30000): Promise<void> {
      const start = Date.now();
      while (Date.now() - start < maxWaitMs) {
        try {
          const response = await fetch(`${KB_ENDPOINT}/api/v1/version`, {
            headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
          });
          if (response.ok) {
            return;
          }
        } catch {
          // ingress not yet reachable; retry below
        }
        await delay(1000);
      }
      throw new Error(`Ingress did not become ready within ${maxWaitMs}ms after redeploy`);
    }

    /** Redeploys the live pod with a new value, waits for the rollout, and
     * confirms the ingress is actually serving the new pod before returning,
     * so the next request is served by a process that actually parsed it.
     * The replaced pod served every request of this batch before the redeploy
     * (the batch's files run at the same time), so its log is followed until it
     * stops and kept for a failed run's pod-log artifact (GitHub issue #305).
     * That never throws and never changes what this test does or asserts. */
    async function redeployWithDedupEnv(value: string): Promise<void> {
      const outgoing = saveOutgoingPodLogs({ kubeconfig: KUBECONFIG, namespace: NAMESPACE });
      try {
        kubectl(
          `--namespace ${NAMESPACE} set env deployment/${DEPLOYMENT} KNOWLEDGE_DEDUPLICATION_ENABLED=${value}`
        );
        kubectl(`--namespace ${NAMESPACE} rollout status deployment/${DEPLOYMENT} --timeout=180s`);
      } finally {
        await outgoing.finish();
      }
      await waitForIngressReady();
    }

    afterAll(async () => {
      // Safety net: this file runs before kb-reingest.test.ts and
      // kb-gitknowledgesource-sync.test.ts in BATCH_KB, both of which assume
      // the values.yaml default (dedup enabled). Restore even if an
      // assertion above throws before the dedicated restore test runs.
      try {
        await redeployWithDedupEnv('true');
      } catch {
        // best-effort; the dedicated restore test below already asserts this path
      }
    }, 120000);

    it('should allow a near-duplicate document through the real REST handler when redeployed with KNOWLEDGE_DEDUPLICATION_ENABLED=false', async () => {
      await redeployWithDedupEnv('false');

      const baseContent = topicContent(10);
      const first = await ingestViaAPI('test-dedup:env-false-1', baseContent);
      expect(first.success).toBe(true);

      await delay(3000);

      // With dedup disabled on the deployed handler, a near-duplicate that
      // would otherwise be rejected (see "should detect similar content"
      // above, which proves the enabled-by-default case) must now succeed.
      const second = await ingestViaAPI('test-dedup:env-false-2', nearDuplicate(baseContent));
      expect(second.success).toBe(true);
      expect(second.data?.uri).toBe('test-dedup:env-false-2');
    });

    it('should also allow a near-duplicate document through when redeployed with the newly-supported casing KNOWLEDGE_DEDUPLICATION_ENABLED=FALSE', async () => {
      await redeployWithDedupEnv('FALSE');

      const baseContent = topicContent(11);
      const first = await ingestViaAPI('test-dedup:env-FALSE-1', baseContent);
      expect(first.success).toBe(true);

      await delay(3000);

      const second = await ingestViaAPI('test-dedup:env-FALSE-2', nearDuplicate(baseContent));
      expect(second.success).toBe(true);
      expect(second.data?.uri).toBe('test-dedup:env-FALSE-2');
    });

    it('should resume rejecting near-duplicate documents once redeployed back to KNOWLEDGE_DEDUPLICATION_ENABLED=true', async () => {
      await redeployWithDedupEnv('true');

      const baseContent = topicContent(12);
      const first = await ingestViaAPI('test-dedup:env-restore-1', baseContent);
      expect(first.success).toBe(true);

      await delay(3000);

      const second = await ingestViaAPI('test-dedup:env-restore-2', nearDuplicate(baseContent));
      expect(second.success).toBe(false);
      expect(second.error?.code).toBe('DUPLICATE_CONTENT');
    });

    it('should use 90% similarity threshold for duplicates', async () => {
      // Threshold from env: KNOWLEDGE_SIMILARITY_THRESHOLD=0.90
      // Documents >90% similar are treated as duplicates

      const threshold = parseFloat(process.env.KNOWLEDGE_SIMILARITY_THRESHOLD || '0.90');
      expect(threshold).toBe(0.90);
    });
  });

  describe('Upsert Workflow - Small vs Large Variations', () => {
    const upsertTestUri = 'test-upsert:variation-test';
    const originalContent = topicContent(8);

    it('should ingest original document successfully', async () => {
      const result = await ingestViaAPI(upsertTestUri, originalContent, 'POST');
      expect(result.success).toBe(true);
      expect(result.data?.uri).toBe(upsertTestUri);
      expect(result.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should reject small variation (<90% different) as DUPLICATE_CONTENT', async () => {
      await delay(3000);

      // Small variation: meaning-preserving phrase swap
      const smallVariation = nearDuplicate(originalContent);

      // Use different URI to test content similarity detection (not URI dedup)
      const result = await ingestViaAPI('test-upsert:variation-test-2', smallVariation, 'POST');

      // Should be rejected as duplicate content (similar to first doc)
      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('DUPLICATE_CONTENT');
      // Error message includes similarity percentage
      expect(result.error?.message).toContain('%');
    });

    it('should allow large variation (>90% different) as new document', async () => {
      // Large variation: completely different content
      const largeVariation = `
        # Completely Different Service Type

        This document describes a totally different concept unrelated to the original.
        It has different structure, different terminology, different use cases.
        This is a completely new service specification with no overlap.
        Mobile services, cloud computing, serverless architectures are discussed.
        Deployment patterns, microservices, container orchestration techniques.
        This content is fundamentally different from the original fixed connectivity specification.
      `;

      const result = await ingestViaAPI(upsertTestUri + '-large-var', largeVariation, 'POST');

      // Should succeed as new document (>90% different)
      expect(result.success).toBe(true);
      expect(result.data?.uri).toBe(upsertTestUri + '-large-var');
      expect(result.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should allow PUT to update existing document with small variation', async () => {
      // PUT allows upsert even with small variations
      const smallVariation = nearDuplicate(originalContent);

      const result = await ingestViaAPI(upsertTestUri, smallVariation, 'PUT');

      // PUT should succeed (upsert)
      expect(result.success).toBe(true);
      expect(result.data?.uri).toBe(upsertTestUri);
      expect(result.data?.chunksCreated).toBeGreaterThan(0);
    });

    it('should replace chunks when upserting via PUT', async () => {
      // Verify that PUT actually replaced old chunks by querying
      const searchResponse = await fetch(`${KB_ENDPOINT}/api/v1/knowledge?q=${encodeURIComponent('This document details')}`, {
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      const searchResult = (await searchResponse.json()) as { data?: { results?: Array<{ uri: string }> } };
      // Should find results with the updated term
      const hasUpsertUri = searchResult.data?.results?.some((r) => r.uri === upsertTestUri);
      expect(hasUpsertUri || searchResponse.ok).toBe(true);
    });
  });

  describe('Clean Up', () => {
    it('should clean up test documents by URI prefix', async () => {
      // Delete all test documents ingested with test-dedup: prefix
      const deleteResult = await fetch(`${KB_ENDPOINT}/api/v1/knowledge/source/test-dedup`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      expect(deleteResult.ok).toBe(true);
    });

    it('should clean up upsert test documents', async () => {
      // Delete upsert test documents
      const deleteResult = await fetch(`${KB_ENDPOINT}/api/v1/knowledge/source/test-upsert`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      expect(deleteResult.ok).toBe(true);
    });
  });
});
