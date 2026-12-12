/**
 * Unit Tests: Mock Server Fixtures
 *
 * Validates that all mock server routes with fixture references
 * point to valid JSON files with the expected response structure.
 */

import { describe, test, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MOCK_SERVER_DIR = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'mock-server'
);
const FIXTURES_DIR = join(MOCK_SERVER_DIR, 'fixtures');

/**
 * Load and parse a fixture file
 */
async function loadFixture(relativePath: string): Promise<unknown> {
  const content = await readFile(join(FIXTURES_DIR, relativePath), 'utf-8');
  return JSON.parse(content);
}

describe('Mock Server Fixtures', () => {
  describe('GET /api/v1/tools - Tool Discovery', () => {
    test('should have valid fixture with tools array and metadata', async () => {
      const fixture = (await loadFixture(
        'tools/discovery-success.json'
      )) as any;

      expect(fixture).toMatchObject({
        success: true,
        data: {
          tools: expect.arrayContaining([
            expect.objectContaining({
              name: expect.any(String),
              description: expect.any(String),
              parameters: expect.any(Array),
            }),
          ]),
          total: expect.any(Number),
        },
        meta: {
          timestamp: expect.any(String),
          version: '1.0.0',
        },
      });

      // Verify specific tools exist with correct structure
      const toolNames = fixture.data.tools.map((t: any) => t.name);
      expect(toolNames).toContain('query');
      expect(toolNames).toContain('recommend');
      expect(toolNames).toContain('remediate');
      expect(toolNames).toContain('operate');
      expect(toolNames).toContain('users');

      // Verify parameters have required fields
      for (const tool of fixture.data.tools) {
        for (const param of tool.parameters) {
          expect(param).toMatchObject({
            name: expect.any(String),
            type: expect.any(String),
            description: expect.any(String),
            required: expect.any(Boolean),
          });
        }
      }

      // Verify total matches actual array length
      expect(fixture.data.total).toBe(fixture.data.tools.length);
    });
  });

  describe('OAuth Endpoints', () => {
    test('GET /.well-known/oauth-authorization-server should have valid metadata', async () => {
      const fixture = (await loadFixture(
        'oauth/authorization-server-metadata.json'
      )) as any;

      expect(fixture).toMatchObject({
        issuer: expect.any(String),
        authorization_endpoint: expect.stringContaining('/authorize'),
        token_endpoint: expect.stringContaining('/token'),
        registration_endpoint: expect.stringContaining('/register'),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
      });
    });

    test('GET /.well-known/oauth-protected-resource should have valid metadata', async () => {
      const fixture = (await loadFixture(
        'oauth/protected-resource-metadata.json'
      )) as any;

      expect(fixture).toMatchObject({
        resource: expect.any(String),
        authorization_servers: expect.arrayContaining([expect.any(String)]),
        bearer_methods_supported: ['header'],
      });
    });

    test('POST /register should return client registration', async () => {
      const fixture = (await loadFixture('oauth/register-success.json')) as any;

      expect(fixture).toMatchObject({
        client_id: expect.any(String),
        client_id_issued_at: expect.any(Number),
        client_name: expect.any(String),
        redirect_uris: expect.arrayContaining([expect.any(String)]),
        grant_types: ['authorization_code'],
        response_types: ['code'],
      });
    });

    test('POST /token should return access token', async () => {
      const fixture = (await loadFixture('oauth/token-success.json')) as any;

      expect(fixture).toMatchObject({
        access_token: expect.any(String),
        token_type: 'bearer',
        expires_in: expect.any(Number),
      });
    });
  });
});
