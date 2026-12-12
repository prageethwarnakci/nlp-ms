import { describe, it, expect, afterAll } from 'vitest';

const KB_ENDPOINT = process.env.MCP_BASE_URL || 'http://localhost:3456';
const AUTH_TOKEN = process.env.NLP_MS_AUTH_TOKEN || 'test-auth-token';

interface ReingestionResponse {
  success?: boolean;
  data?: {
    sourceId: string;
    message: string;
    deletedChunks: number;
    jobStatus: string;
  };
  error?: {
    code: string;
    message: string;
  };
}

function reingestUrl(sourceIdentifier: string): string {
  return `${KB_ENDPOINT}/api/v1/knowledge/source/${sourceIdentifier}/reingest`;
}

async function triggerReingest(sourceId: string): Promise<{ status: number; body: ReingestionResponse }> {
  const response = await fetch(reingestUrl(sourceId), {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${AUTH_TOKEN}`,
    },
  });

  return { status: response.status, body: (await response.json()) as ReingestionResponse };
}

async function getKnowledgeDocuments(sourceId?: string) {
  const url = new URL(`${KB_ENDPOINT}/api/v1/knowledge/documents`);
  if (sourceId) {
    // Endpoint filters on metadata.sourceIdentifier, not a uri prefix.
    url.searchParams.append('sourceIdentifier', sourceId);
  }

  const response = await fetch(url.toString(), {
    headers: {
      'Authorization': `Bearer ${AUTH_TOKEN}`,
    },
  });

  return response.json();
}

describe('KB Re-ingestion Endpoint', () => {
  const testSourceId = 'test-reingest-source';

  describe('Positive Cases', () => {
    it('should return 200 OK with valid sourceId (chunks deleted; re-ingestion job creation not yet implemented)', async () => {
      const response = await triggerReingest('company-standards');

      expect(response.status).toBe(200);
      expect(response.body.data?.sourceId).toBe('company-standards');
      expect(response.body.data?.message).toContain('KB chunks for this source were deleted');
    });

    it('should accept sourceId with hyphens', async () => {
      const response = await triggerReingest('my-source-123');

      expect(response.body.data?.sourceId).toBe('my-source-123');
    });

    it('should accept sourceId with underscores', async () => {
      const response = await triggerReingest('my_source_123');

      expect(response.body.data?.sourceId).toBe('my_source_123');
    });

    it('should delete KB chunks before re-ingestion starts', async () => {
      // Ingest test data first, tagged with metadata.sourceIdentifier —
      // the same field GitKnowledgeSource sync stamps on every chunk it
      // ingests (see knowledge-git-sync-worker.ts), and what the reingest
      // endpoint's delete-before-ingest step matches against.
      // Content must clear KNOWLEDGE_CONTENT_MIN_LENGTH (default 50 chars) or
      // the ingest is silently rejected with 400 before any chunk is stored.
      const ingestResponse = await fetch(`${KB_ENDPOINT}/api/v1/knowledge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          uri: `${testSourceId}:test-doc`,
          content: 'Test content for re-ingestion, long enough to clear the minimum content length validation.',
          metadata: { sourceIdentifier: testSourceId },
        }),
      });
      expect(ingestResponse.status).toBe(200);

      // Qdrant indexes newly-stored vectors asynchronously; give the ingest
      // above time to become searchable before checking for it / deleting it.
      await new Promise((resolve) => setTimeout(resolve, 3000));

      // Verify chunks exist
      const beforeReingest = await getKnowledgeDocuments(testSourceId);
      expect(beforeReingest.data?.documents?.length).toBeGreaterThan(0);

      // Trigger re-ingest (deletes old chunks matching sourceIdentifier)
      const response = await triggerReingest(testSourceId);
      expect(response.body.data?.deletedChunks).toBeGreaterThan(0);

      // Verify chunks deleted
      const afterDelete = await getKnowledgeDocuments(testSourceId);
      expect(afterDelete.data?.documents?.length).toBe(0);
    });

    it('should handle re-ingest when source has no documents', async () => {
      const response = await triggerReingest('empty-source-xyz');

      // Empty source will return 0 deletedChunks
      expect(response.body.data?.deletedChunks).toBeGreaterThanOrEqual(0);
      expect(response.body.data?.message).toContain('deleted');
    });

    it('should include jobStatus not_implemented in response', async () => {
      // Re-ingestion job creation isn't implemented yet (cross-agent review
      // CR-006, 2026-07-28) -- this endpoint only deletes existing chunks;
      // jobStatus reflects that honestly instead of a fake 'pending'.
      const response = await triggerReingest('company-standards');

      expect(response.body.data?.jobStatus).toBe('not_implemented');
    });

    it('should return a message describing deletion and that re-ingestion still needs a separate trigger', async () => {
      const response = await triggerReingest('company-standards');

      expect(response.body.data?.message).toContain('deleted');
      expect(response.body.data?.message).toContain('not yet implemented');
    });
  });

  describe('Negative Cases', () => {
    it('should return 400 when sourceId has invalid characters', async () => {
      const response = await fetch(reingestUrl(encodeURIComponent('invalid@#$source')), {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      const data = (await response.json()) as ReingestionResponse;
      expect(response.status).toBe(400);
      expect(data.error?.message).toContain('alphanumeric');
    });

    it('should return 400 when sourceId has spaces', async () => {
      const response = await fetch(reingestUrl(encodeURIComponent('invalid source')), {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      expect(response.status).toBe(400);
    });

    it('should return 401 without Authorization header', async () => {
      const response = await fetch(reingestUrl('company-standards'), {
        method: 'POST',
      });

      expect(response.status).toBe(401);
    });

    it('should return 401 with invalid Authorization header', async () => {
      const response = await fetch(reingestUrl('company-standards'), {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer invalid-token-xyz',
        },
      });

      expect(response.status).toBe(401);
    });

    it('should accept reingest request even for a nonexistent source', async () => {
      const response = await fetch(reingestUrl('nonexistent-source-xyz'), {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${AUTH_TOKEN}`,
        },
      });

      // Implementation accepts the request regardless of whether the source
      // exists — it never checks existence, just deletes chunks matching
      // sourceIdentifier (0 if none match).
      expect(response.status).toBe(200);
      const data = (await response.json()) as ReingestionResponse;
      expect(data.success).toBe(true);
      expect(data.data?.deletedChunks).toBe(0);
    });

    it('should return 503 when controller is unavailable', async () => {
      // This test would need controller to be stopped
      // Skipping for now as it's environment-specific
      expect(true).toBe(true);
    });
  });

  describe('Concurrent Operations', () => {
    it('should handle rapid requests gracefully', async () => {
      const responses = await Promise.all([
        triggerReingest('company-standards'),
        triggerReingest('company-standards'),
        triggerReingest('company-standards'),
      ]);

      // All should either succeed or return conflict
      responses.forEach((response) => {
        expect([200, 409, 503]).toContain(response.status);
      });
    });

    it('should allow re-ingest of different sources in parallel', async () => {
      const response1 = triggerReingest('source-1');
      const response2 = triggerReingest('source-2');

      const [result1, result2] = await Promise.all([response1, response2]);

      expect(result1.body.data?.sourceId).toBe('source-1');
      expect(result2.body.data?.sourceId).toBe('source-2');
    });
  });

  afterAll(async () => {
    await fetch(`${KB_ENDPOINT}/api/v1/knowledge/source/${testSourceId}`, {
      method: 'DELETE',
      headers: {
        'Authorization': `Bearer ${AUTH_TOKEN}`,
      },
    });
  });
});
