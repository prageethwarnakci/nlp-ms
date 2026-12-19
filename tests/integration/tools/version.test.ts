/**
 * Integration Test: Version Tool
 *
 * Tests the version tool via REST API against a real test cluster.
 * Validates that the tool returns comprehensive system status information.
 *
 * NOTE: Written based on actual API response inspection following PRD best practices.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import packageJson from '../../../package.json';
import { CURRENT_MODELS } from '../../../src/core/model-config.js';

describe.concurrent('Version Tool Integration', () => {
  const integrationTest = new IntegrationTest();

  // Get expected provider and model based on test environment configuration.
  // Mirrors ai-provider-factory.ts's own model-resolution precedence: an
  // explicit AI_MODEL always wins for every provider, including the native
  // anthropic/anthropic_opus/anthropic_haiku providers — a custom
  // AI_PROVIDER_BASE_URL may point at a gateway (e.g. an internal
  // LiteLLM/Bedrock proxy) with its own model catalog. Without an AI_MODEL
  // override, the anthropic-typed providers fall back to the literal
  // 'claude-3-5-haiku' (the zero-config quick-start default — NOT
  // CURRENT_MODELS[provider], which is a different value used only when no
  // AI_MODEL/ANTHROPIC_API_KEY zero-config path applies); every other
  // provider falls back to its own CURRENT_MODELS entry.
  const aiProvider = process.env.AI_PROVIDER || 'anthropic';
  const isAnthropicNativeProvider = ['anthropic', 'anthropic_opus', 'anthropic_haiku'].includes(aiProvider);
  const expectedModelName =
    process.env.AI_MODEL ||
    (isAnthropicNativeProvider ? 'claude-3-5-haiku' : CURRENT_MODELS[aiProvider as keyof typeof CURRENT_MODELS]);

  // All providers use VercelProvider (PRD #238), providerType matches the configured provider
  const expectedProviderType = aiProvider;

  // Embedding config depends on whether local embeddings are used (CI) or OpenAI (local dev)
  const useLocalEmbeddings = process.env.USE_LOCAL_EMBEDDINGS === 'true';
  const expectedEmbedding = useLocalEmbeddings
    ? { available: true, provider: 'custom', model: 'custom', dimensions: 384 }
    : {
        available: true,
        provider: 'openai',
        model: 'text-embedding-3-small',
        dimensions: 1536,
      };

  // Integration tests always run in-cluster (MCP deployed in Kind, accessed via ingress)

  describe('System Status via REST API', () => {
    test('should return comprehensive system status with correct structure', async () => {
      // Define expected response structure (based on actual API inspection)
      const expectedVersionResponse = {
        success: true,
        data: {
          tool: 'version',
          executionTime: expect.any(Number), // Variable - execution time varies
          result: {
            status: 'success',
            // PRD #380: Identity from static token auth (test base class injects NLP_MS_AUTH_TOKEN)
            identity: {
              userId: 'anonymous',
              groups: [],
              source: 'token',
            },
            system: {
              version: {
                version: packageJson.version,
                nodeVersion: expect.stringMatching(/^v\d+\.\d+\.\d+/),
                platform: 'linux',
                arch: expect.any(String),
              },
              vectorDB: {
                connected: true,
                url: expect.stringContaining('qdrant'), // Service DNS in-cluster
                collections: {
                  patterns: expect.objectContaining({
                    exists: true,
                  }),
                  policies: expect.objectContaining({
                    exists: true,
                  }),
                  capabilities: expect.objectContaining({
                    exists: true,
                  }),
                  // The resources collection is populated only by the removed
                  // resource-sync REST endpoints; with no ingestion path left,
                  // a fresh cluster will never report it as existing.
                  resources: expect.objectContaining({
                    exists: false,
                  }),
                  knowledgeBase: expect.objectContaining({
                    exists: true,
                  }),
                },
              },
              embedding: expectedEmbedding,
              aiProvider: {
                connected: true,
                keyConfigured: true,
                providerType: expectedProviderType,
                modelName: expectedModelName, // Dynamic based on AI_PROVIDER env var
              },
              kubernetes: {
                connected: true,
                kubeconfig: 'in-cluster', // PRD #343: uses plugin
                clusterInfo: {
                  context: 'in-cluster',
                  version: expect.stringMatching(/^v\d+\.\d+\.\d+/),
                  // PRD #343: endpoint not available from kubectl version
                },
              },
              capabilities: {
                systemReady: true,
                vectorDBHealthy: true,
                collectionAccessible: true,
                storedCount: expect.any(Number),
                lastDiagnosis: expect.stringMatching(
                  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
                ),
              },
              kyverno: {
                installed: true,
                // The appVersion of the chart that run-integration-tests.sh pins (GitHub #608)
                version: '1.20.0',
                webhookReady: true,
                policyGenerationReady: true,
              },
              // PRD #66: Plugin stats (16 tools: 5 kubectl + 10 vector/collection + 1 knowledge —
              // down from 40; removed all 10 helm_* tools, 11 more kubectl_* tools,
              // collection_list/collection_delete, and shell_exec, none of which had
              // any caller in nlp-ms's source). GitHub issue #278 added vector_update_payload,
              // the write of every knowledge-base lifecycle flip: 17.
              plugins: {
                pluginCount: 1,
                toolCount: 17,
                plugins: [
                  {
                    name: 'agentic-tools',
                    version: '1.0.0',
                    toolCount: 17,
                  },
                ],
              },
              // PRD #358: MCP server stats (Prometheus MCP server deployed in test cluster)
              mcpServers: {
                serverCount: 1,
                toolCount: 6,
                servers: [
                  {
                    name: 'prometheus',
                    version: expect.any(String),
                    endpoint: expect.stringContaining('prometheus-mcp'),
                    attachTo: expect.arrayContaining(['remediate', 'query']),
                    toolCount: 6,
                    tools: expect.arrayContaining([
                      'execute_query',
                      'execute_range_query',
                      'list_metrics',
                      'get_metric_metadata',
                      'get_targets',
                      'health_check',
                    ]),
                  },
                ],
              },
            },
            summary: {
              overall: 'healthy', // Specific - test environment should be healthy
              patternSearch: expect.stringMatching(
                /^(semantic\+keyword|keyword|semantic)$/
              ), // Pattern - search capabilities
              capabilityScanning: 'ready', // Specific - capability scanning should be ready
              kubernetesAccess: 'connected', // Specific - should match kubernetes.connected
              policyIntentManagement: 'ready', // Specific - policy intent management should be ready (available without Kyverno)
              kyvernoPolicyGeneration: 'ready', // Specific - Kyverno policy generation should be ready (requires Kyverno)
              capabilities: expect.arrayContaining([
                'policy-intent-management', // Available with Vector DB and embedding service
                'capability-scanning',
                'semantic-search',
                'ai-recommendations',
                'kubernetes-integration',
                'kyverno-policy-generation', // Available only when Kyverno is installed
              ]), // Pattern - should contain all expected capabilities
            },
            timestamp: expect.stringMatching(
              /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
            ), // Pattern - ISO timestamp
            // PRD #320: Version tool returns visualizationUrl
            visualizationUrl: expect.stringMatching(
              /^https:\/\/dot-ai-ui\.test\.local\/v\/ver-\d+-[a-f0-9]+$/
            ),
          },
        },
        meta: {
          timestamp: expect.stringMatching(
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
          ), // Pattern - ISO timestamp
          // Pattern - format is predictable: <prefix>_<ms>_<uuid> (OpenSpec change lift-single-replica-guard, design D1, GitHub issue #406)
          requestId: expect.stringMatching(/^rest_\d+_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
          version: 'v1', // Specific - API version is fixed
        },
      };

      // Call version tool via REST API
      const response = await integrationTest.httpClient.get('/api/v1/version');

      // PRD #343: Diagnostic assertions for plugin system
      const system = response.data?.result?.system;
      const plugins = system?.plugins;
      const kubernetes = system?.kubernetes;
      const kyverno = system?.kyverno;

      // Plugin system diagnostics
      expect(
        plugins,
        'plugins field missing - PluginManager not passed to handleVersionTool?'
      ).toBeDefined();
      expect(
        plugins?.pluginCount,
        `Plugin discovery failed: found ${plugins?.pluginCount} plugins. Check plugins.json mounted at /etc/nlp-ms/ and plugin service reachable`
      ).toBe(1);
      // 17 tools in agentic-tools plugin (5 kubectl + 11 vector/collection + 1 knowledge -
      // PRD #66 removed 24 tools with zero callers in nlp-ms's source; GitHub issue #278 added
      // vector_update_payload)
      expect(
        plugins?.toolCount,
        `Expected 17 tools, found ${plugins?.toolCount}. Check agentic-tools registration`
      ).toBe(17);
      expect(
        plugins?.plugins?.[0]?.name,
        'agentic-tools plugin not in discovered plugins'
      ).toBe('agentic-tools');

      // Kubernetes via plugin diagnostics
      expect(
        kubernetes?.connected,
        `Kubernetes not connected: ${kubernetes?.error || 'unknown'}. kubectl_version tool failed?`
      ).toBe(true);
      expect(
        kubernetes?.clusterInfo?.version,
        'K8s version missing from kubectl_version response'
      ).toBeDefined();

      // Kyverno via plugin diagnostics
      expect(
        kyverno?.installed,
        `Kyverno not detected: ${kyverno?.error || kyverno?.reason || 'unknown'}`
      ).toBe(true);
      expect(
        kyverno?.policyGenerationReady,
        `Kyverno not ready: ${kyverno?.reason || 'unknown'}`
      ).toBe(true);

      // PRD #358: MCP server diagnostics
      const mcpServers = system?.mcpServers;
      expect(
        mcpServers,
        'mcpServers field missing - McpClientManager not initialized?'
      ).toBeDefined();
      expect(
        mcpServers?.serverCount,
        `MCP server discovery failed: found ${mcpServers?.serverCount} servers. Check mcp-servers.json ConfigMap and Prometheus MCP server reachable`
      ).toBe(1);
      expect(
        mcpServers?.toolCount,
        `Expected 6 MCP tools, found ${mcpServers?.toolCount}. Check Prometheus MCP server tool registration`
      ).toBe(6);
      expect(
        mcpServers?.servers?.[0]?.name,
        'Prometheus MCP server not in discovered servers'
      ).toBe('prometheus');

      // Single comprehensive assertion using expected structure
      expect(response).toMatchObject(expectedVersionResponse);
    }, 30000);

  });

  describe('GET /api/v1/version (dedicated no-body endpoint)', () => {
    test('should succeed with no request body', async () => {
      // GET requests never carry a parsed body (only POST/PUT are parsed —
      // see src/interfaces/mcp.ts), so this route must not require one.
      const response = await integrationTest.httpClient.get('/api/v1/version');

      expect(response).toMatchObject({
        success: true,
        data: {
          tool: 'version',
          result: {
            status: 'success',
          },
        },
      });
    }, 30000);

    test('should reject POST with method not allowed', async () => {
      const response = await integrationTest.httpClient.post(
        '/api/v1/version',
        {}
      );

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: expect.stringContaining('Only GET method allowed'),
        },
      });
    });
  });

  describe('Test Environment Validation', () => {
    test('should use test-specific configuration', async () => {
      // Define expected response structure for test environment validation
      const expectedTestResponse = {
        success: true,
        data: {
          tool: 'version',
          executionTime: expect.any(Number),
          result: {
            status: 'success',
            system: {
              kubernetes: {
                connected: true,
                kubeconfig: 'in-cluster', // PRD #343: uses plugin
                clusterInfo: {
                  context: 'in-cluster',
                  version: expect.stringMatching(/^v\d+\.\d+\.\d+/),
                  // PRD #343: endpoint not available from kubectl version
                },
              },
            },
          },
        },
        meta: {
          timestamp: expect.stringMatching(
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
          ),
          requestId: expect.stringMatching(/^rest_\d+_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
          version: 'v1',
        },
      };

      const response = await integrationTest.httpClient.get('/api/v1/version');

      // Validate test environment configuration in API response
      expect(response).toMatchObject(expectedTestResponse);
    });
  });

  describe('Error Handling', () => {
    test('should handle invalid endpoints gracefully', async () => {
      // The generic /api/v1/tools/:toolName catch-all (which used to return an
      // application-level TOOL_NOT_FOUND for an unknown tool name) was removed;
      // an unrecognized path now fails at the route-registry level instead.
      const expectedErrorResponse = {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: 'API endpoint not found',
        },
      };

      const response = await integrationTest.httpClient.get(
        '/api/v1/nonexistent'
      );

      // Single comprehensive assertion using expected structure
      expect(response).toMatchObject(expectedErrorResponse);
    });
  });
});
