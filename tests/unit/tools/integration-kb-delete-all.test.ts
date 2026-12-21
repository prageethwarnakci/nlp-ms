import { describe, test, expect, vi } from 'vitest';
import { deleteAllKnowledge } from '../../integration/helpers/kb-delete-all.js';
import type { RestApiResponse } from '../../integration/helpers/http-client.js';

// GitHub issue #371. Integration setups wipe the knowledge base with DELETE /api/v1/knowledge and
// then ingest their fixtures. They used to ignore the delete's response, so a delete-all that
// failed (the server's call to the plugin answered "fetch failed") surfaced later as a misleading
// 409 DUPLICATE_URI from the first ingest. deleteAllKnowledge stops the setup at once, with the
// delete's own response, when the delete-all does not succeed.

// Copy of the CI rerun grep in .github/workflows/ci.yml, step "Re-run failed test file on
// known AI-provider-transient failure" (`grep -qE "Error during investigation|API error:|sampling error"`).
// If that pattern changes, change this copy with it.
const CI_RERUN_SIGNATURE = /Error during investigation|API error:|sampling error/;

/**
 * The response the server gives to a failed delete-all (src/interfaces/rest-api.ts handleKnowledgeDelete). Since
 * #375 (#386) `details.error` names the requestId instead of the exception's text; the cause, such as
 * `fetch failed (UND_ERR_SOCKET: other side closed)`, is in the server's `DeleteAll knowledge base operation failed`
 * log line with that requestId.
 */
const FAILED_DELETE_ALL: RestApiResponse = {
  success: false,
  error: {
    code: 'DELETE_ERROR',
    message: 'Delete all operation failed',
    details: {
      message: 'Delete all operation failed',
      operation: 'deleteAll',
      error: 'An unexpected error occurred while deleting all knowledge base chunks (requestId rest_1764927502371_ab12cd)',
    },
  },
};

function clientAnswering(response: RestApiResponse) {
  return { delete: vi.fn().mockResolvedValue(response) };
}

describe('deleteAllKnowledge (integration helper, #371)', () => {
  describe('Positive cases', () => {
    test('sends DELETE /api/v1/knowledge once and returns the response when it succeeds', async () => {
      const ok: RestApiResponse = { success: true, data: { chunksDeleted: 31 } };
      const client = clientAnswering(ok);

      await expect(deleteAllKnowledge(client)).resolves.toBe(ok);
      expect(client.delete).toHaveBeenCalledTimes(1);
      expect(client.delete).toHaveBeenCalledWith('/api/v1/knowledge');
    });

    test('accepts a delete-all of an empty knowledge base', async () => {
      const client = clientAnswering({ success: true, data: { chunksDeleted: 0 } });

      await expect(deleteAllKnowledge(client)).resolves.toMatchObject({ success: true });
    });
  });

  describe('Negative cases', () => {
    test("throws with the delete's own response when the delete-all fails", async () => {
      const client = clientAnswering(FAILED_DELETE_ALL);

      const error = await deleteAllKnowledge(client).catch((e) => e);

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('DELETE /api/v1/knowledge');
      expect(error.message).toContain('"code":"DELETE_ERROR"');
      // The requestId finds the server log line that carries the cause.
      expect(error.message).toContain('(requestId rest_1764927502371_ab12cd)');
      expect(client.delete).toHaveBeenCalledTimes(1);
    });

    test('throws when the response carries no success flag', async () => {
      const client = { delete: vi.fn().mockResolvedValue({} as RestApiResponse) };

      await expect(deleteAllKnowledge(client)).rejects.toThrow('DELETE /api/v1/knowledge');
    });

    test('throws when the client answers nothing', async () => {
      const client = { delete: vi.fn().mockResolvedValue(undefined as unknown as RestApiResponse) };

      await expect(deleteAllKnowledge(client)).rejects.toThrow('DELETE /api/v1/knowledge');
    });

    test('lets a rejected request propagate unchanged', async () => {
      const refused = new Error('connect ECONNREFUSED');
      const client = { delete: vi.fn().mockRejectedValue(refused) };

      await expect(deleteAllKnowledge(client)).rejects.toBe(refused);
    });

    // The CI rerun step re-runs a failed file only on an AI-provider-transient signature. A failed
    // delete-all is not one: the plugin already retries the Qdrant read that failed in #371 once,
    // so a delete-all that still fails is a real fault, and must fail the job.
    test('its failure is not matched by the CI rerun signature', async () => {
      const error = await deleteAllKnowledge(clientAnswering(FAILED_DELETE_ALL)).catch((e) => e);

      expect(CI_RERUN_SIGNATURE.test(error.message)).toBe(false);
    });
  });
});
